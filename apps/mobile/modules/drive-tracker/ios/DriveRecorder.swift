// Runs the detector on the phone's location, in the background too, and asks
// about each drive with a notification that can be answered right there.
// iOS starts the app for this even when it isn't open, without React Native,
// so everything up to the saved answer happens here. lib/drives.ts sends it on.
// Everything here runs on the main queue.
import CoreLocation
import MapKit
import UIKit
import UserNotifications

final class DriveRecorder: NSObject, CLLocationManagerDelegate {
  static let shared = DriveRecorder()

  /// The app is listening: something changed.
  var onChange: (() -> Void)?

  private(set) var config = RecorderConfig()
  private(set) var drives: [StoredDrive] = []
  private var bookings: [Booking] = []
  private var detector = DriveDetector()
  private var manager: CLLocationManager?
  private var clock: Timer?
  private var lastSave = Date.distantPast
  private var started = false
  private var wantsAlways = false
  private var working = false
  private var workAgain = false
  private var placesTask = UIBackgroundTaskIdentifier.invalid

  // MARK: - Starting

  /// At every launch, also one iOS makes in the background.
  func start() {
    guard !started else { return }
    guard DriveStore.readable else {
      // Not unlocked since the phone restarted.
      NotificationCenter.default.addObserver(
        self, selector: #selector(unlocked), name: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil
      )
      return
    }
    started = true
    config = DriveStore.load("config", or: RecorderConfig())
    drives = DriveStore.load("drives", or: [])
    bookings = DriveStore.load("bookings", or: [])
    detector = DriveStore.load("detector", or: DriveDetector())
    let manager = CLLocationManager()
    manager.delegate = self
    self.manager = manager
    registerCategories()
    NotificationCenter.default.addObserver(
      self, selector: #selector(opened), name: UIApplication.didBecomeActiveNotification, object: nil
    )
    guard config.enabled else { return }
    listen()
    handle(detector.resume(at: now))
    work()
  }

  @objc private func unlocked() { start() }

  @objc private func opened() {
    guard config.enabled else { return }
    work()
    changed()
  }

  private var now: Double { Date().timeIntervalSince1970 }

  // MARK: - On and off

  func setEnabled(_ on: Bool) {
    start()
    guard started else { return }
    config.enabled = on
    DriveStore.save("config", config)
    if on {
      askPermission()
      listen()
    } else {
      stopListening()
      detector = DriveDetector()
      DriveStore.save("detector", detector)
    }
    changed()
  }

  /// Signing out: nothing stays on the phone.
  func clear() {
    start()
    stopListening()
    for d in drives { removeNotification(d.id) }
    config.enabled = false
    drives = []
    bookings = []
    detector = DriveDetector()
    DriveStore.clear()
    DriveStore.save("config", config)
    changed()
  }

  /// "While using" first, then "Always", in iOS's own prompts.
  func askPermission() {
    guard let manager else { return }
    switch manager.authorizationStatus {
    case .notDetermined:
      wantsAlways = true
      manager.requestWhenInUseAuthorization()
    case .authorizedWhenInUse:
      manager.requestAlwaysAuthorization()
    default:
      break
    }
  }

  private func listen() {
    guard let manager else { return }
    manager.startMonitoringSignificantLocationChanges()
    watchRegions()
  }

  private func stopListening() {
    gps(on: false)
    manager?.stopMonitoringSignificantLocationChanges()
    for region in manager?.monitoredRegions ?? [] where region.identifier.hasPrefix("drive-") {
      manager?.stopMonitoring(for: region)
    }
  }

  /// Leaving a circle around the car, or around where the phone is, wakes the app.
  private func watchRegions() {
    guard let manager, CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) else { return }
    for region in manager.monitoredRegions where region.identifier.hasPrefix("drive-") { manager.stopMonitoring(for: region) }
    var spots: [(String, GeoPoint)] = []
    if let car = detector.car { spots.append(("drive-car", car)) }
    if let me = detector.me, detector.car.map({ $0.meters(to: me) > 100 }) ?? true { spots.append(("drive-me", me)) }
    for (name, point) in spots {
      let region = CLCircularRegion(
        center: CLLocationCoordinate2D(latitude: point.lat, longitude: point.lon),
        radius: DriveDetector.wakeMeters, identifier: name
      )
      region.notifyOnEntry = false
      region.notifyOnExit = true
      manager.startMonitoring(for: region)
    }
  }

  private func gps(on: Bool) {
    guard let manager else { return }
    clock?.invalidate()
    clock = nil
    guard on else {
      manager.stopUpdatingLocation()
      return
    }
    manager.desiredAccuracy = kCLLocationAccuracyBest
    manager.activityType = .automotiveNavigation
    manager.pausesLocationUpdatesAutomatically = false
    manager.allowsBackgroundLocationUpdates = true
    manager.startUpdatingLocation()
    clock = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
      guard let self else { return }
      self.handle(self.detector.tick(at: self.now))
    }
  }

  // MARK: - Location

  func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard config.enabled else { return }
    for l in locations where l.horizontalAccuracy >= 0 {
      handle(detector.add(Fix(
        point: GeoPoint(lat: l.coordinate.latitude, lon: l.coordinate.longitude),
        accuracy: l.horizontalAccuracy, speed: l.speedAccuracy >= 0 ? l.speed : -1, time: l.timestamp.timeIntervalSince1970
      )))
    }
  }

  func locationManager(_ manager: CLLocationManager, didExitRegion region: CLRegion) {
    guard config.enabled, region.identifier.hasPrefix("drive-") else { return }
    handle(detector.wake(at: now))
  }

  func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    NSLog("[drives] location: \(error.localizedDescription)")
  }

  func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    if wantsAlways, manager.authorizationStatus == .authorizedWhenInUse {
      wantsAlways = false
      manager.requestAlwaysAuthorization()
    }
    if config.enabled { listen() }
    changed()
  }

  private func handle(_ events: [DriveDetector.Event]) {
    for event in events {
      switch event {
      case .watch:
        gps(on: true)
      case .rest:
        gps(on: false)
        watchRegions()
      case .finished(let d):
        drives.append(StoredDrive(
          id: UUID().uuidString.lowercased(), startedAt: d.startedAt, endedAt: d.endedAt,
          km: (d.meters / 100).rounded() / 10, start: d.start, end: d.end,
          gap: d.gap, seen: d.gap >= 80 ? d.seen : nil
        ))
        saveDrives()
        work()
      }
    }
    if !events.isEmpty || Date().timeIntervalSince(lastSave) >= 10 {
      lastSave = Date()
      DriveStore.save("detector", detector)
    }
  }

  // MARK: - Places, showings and the question

  /// Looks up addresses, matches showings and asks about new drives. Safe to
  /// call any time: what couldn't be looked up is tried again at the next call.
  private func work() {
    guard !working else {
      workAgain = true
      return
    }
    working = true
    letGo()
    // iOS may call time before the lookups end: let go, or it closes the app.
    placesTask = UIApplication.shared.beginBackgroundTask(withName: "drive-places") { [weak self] in self?.letGo() }
    Task { @MainActor in
      repeat {
        workAgain = false
        await lookUp()
        settle()
      } while workAgain
      working = false
      changed()
      letGo()
    }
  }

  private func letGo() {
    guard placesTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(placesTask)
    placesTask = .invalid
  }

  @MainActor private func lookUp() async {
    for id in drives.filter({ !$0.placesDone && $0.answer != "personal" && $0.answer != "not_my_car" }).map(\.id) {
      guard let d = drives.first(where: { $0.id == id }), let start = d.start, let end = d.end else { continue }
      let to = await place(at: end)
      let from = await place(at: start)
      var road: Double?
      if let seen = d.seen { road = await roadMeters(from: start, to: seen) }
      // Answered meanwhile: a personal drive keeps no places.
      guard let i = drives.firstIndex(where: { $0.id == id }), drives[i].end != nil else { continue }
      if let road, drives[i].seen != nil {
        drives[i].km = ((drives[i].km + (road - drives[i].gap) / 1000) * 10).rounded() / 10
        drives[i].seen = nil
      }
      drives[i].toPlace = to.map(Self.label) ?? drives[i].toPlace
      drives[i].fromPlace = from.map(Self.label) ?? drives[i].fromPlace
      drives[i].toNumber = to?.subThoroughfare.flatMap { Int($0.prefix { $0.isNumber }) }
      drives[i].toStreet = to?.thoroughfare
      drives[i].placesDone = (to != nil && from != nil && drives[i].seen == nil) || now - d.endedAt > 2 * 86_400
      if drives[i].placesDone, drives[i].answer != nil {
        drives[i].start = nil
        drives[i].end = nil
      }
      saveDrives()
    }
    let soon = bookings.filter { $0.point == nil && $0.lookups < 3 && $0.endsAt > now - 2 * 86_400 }.map(\.id)
    for id in soon {
      guard let b = bookings.first(where: { $0.id == id }) else { continue }
      let found = try? await CLGeocoder().geocodeAddressString("\(b.address), New Brunswick, Canada")
      guard let i = bookings.firstIndex(where: { $0.id == id }) else { continue }
      bookings[i].lookups += 1
      // Only an exact house: the middle of a town would match nothing, or the wrong thing.
      if let p = found?.first(where: { $0.subThoroughfare != nil })?.location?.coordinate {
        bookings[i].point = GeoPoint(lat: p.latitude, lon: p.longitude)
      }
      DriveStore.save("bookings", bookings)
    }
  }

  private func settle() {
    for i in drives.indices where drives[i].answer == nil {
      let d = drives[i]
      if d.bookingId == nil, !d.notShowing, let end = d.end,
         let b = ShowingMatch.find(parked: end, number: d.toNumber, street: d.toStreet, at: d.endedAt, in: bookings) {
        drives[i].bookingId = b.id
        drives[i].bookingAddress = b.address
        drives[i].notified = false
      }
      if !drives[i].notified {
        drives[i].notified = true
        notify(drives[i])
      }
    }
    saveDrives()
  }

  @MainActor private func place(at point: GeoPoint) async -> CLPlacemark? {
    try? await CLGeocoder().reverseGeocodeLocation(CLLocation(latitude: point.lat, longitude: point.lon)).first
  }

  /// The shortest way by road for the start the GPS missed. Nil offline. A road
  /// far longer than the straight line is the wrong side of a divided highway
  /// or a bad guess, so the straight line stays.
  @MainActor private func roadMeters(from: GeoPoint, to: GeoPoint) async -> Double? {
    func item(_ p: GeoPoint) -> MKMapItem {
      MKMapItem(placemark: MKPlacemark(coordinate: CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon)))
    }
    let request = MKDirections.Request()
    request.source = item(from)
    request.destination = item(to)
    request.transportType = .automobile
    request.requestsAlternateRoutes = true
    do {
      let routes = try await MKDirections(request: request).calculate().routes
      let straight = from.meters(to: to)
      guard let road = routes.map(\.distance).min(), road >= straight, road <= straight * 3 + 300 else { return straight }
      return road
    } catch let error as MKError where error.code == .directionsNotFound || error.code == .placemarkNotFound {
      return from.meters(to: to)
    } catch {
      return nil
    }
  }

  private static func label(_ p: CLPlacemark) -> String {
    let street = [p.subThoroughfare, p.thoroughfare].compactMap { $0 }.joined(separator: " ")
    let parts = [street.isEmpty ? (p.name ?? "") : street, p.locality ?? ""].filter { !$0.isEmpty }
    return parts.joined(separator: ", ")
  }

  // MARK: - Notifications

  private static let english = [
    "askTitle": "Was this drive business or personal?",
    "askBody": "{km} km, {from} to {to}",
    "askBodyShort": "{km} km",
    "showingTitle": "Drive logged as a showing",
    "showingBody": "{address}, {km} km",
    "business": "Something else for work",
    "businessPrompt": "What was the trip for?",
    "save": "Save",
    "personal": "Personal",
    "notMyCar": "Not my car",
    "notShowing": "Not a showing",
  ]

  /// Work trips answered with one tap, by their name in the mileage log
  /// (MILEAGE_TRIP_PURPOSES in core).
  private static let oneTap = ["Client showing", "Listing appointment", "Client meeting"]

  private func word(_ key: String) -> String { config.words[key] ?? Self.english[key] ?? key }

  func setWords(_ words: [String: String]) {
    start()
    guard started, words != config.words else { return }
    config.words = words
    DriveStore.save("config", config)
    registerCategories()
  }

  private func registerCategories() {
    let business = UNTextInputNotificationAction(
      identifier: "drive-business", title: word("business"), options: [],
      textInputButtonTitle: word("save"), textInputPlaceholder: word("businessPrompt")
    )
    let personal = UNNotificationAction(identifier: "drive-personal", title: word("personal"), options: [])
    let work = Self.oneTap.map { UNNotificationAction(identifier: "drive-for-\($0)", title: word($0), options: []) }
    let notMine = UNNotificationAction(identifier: "drive-not_my_car", title: word("notMyCar"), options: [])
    let notShowing = UNNotificationAction(identifier: "drive-not_showing", title: word("notShowing"), options: [])
    let ours: Set<UNNotificationCategory> = [
      UNNotificationCategory(identifier: "drive-ask", actions: [personal] + work + [business, notMine], intentIdentifiers: []),
      UNNotificationCategory(identifier: "drive-showing", actions: [notShowing], intentIdentifiers: []),
    ]
    let center = UNUserNotificationCenter.current()
    center.getNotificationCategories { others in
      center.setNotificationCategories(others.filter { !$0.identifier.hasPrefix("drive-") }.union(ours))
    }
  }

  private func notify(_ d: StoredDrive) {
    let content = UNMutableNotificationContent()
    let km = String(format: "%.1f", locale: Locale.current, d.km)
    if let address = d.bookingAddress {
      content.title = word("showingTitle")
      content.body = word("showingBody").replacingOccurrences(of: "{address}", with: address).replacingOccurrences(of: "{km}", with: km)
      content.categoryIdentifier = "drive-showing"
    } else {
      content.title = word("askTitle")
      if let from = d.fromPlace, let to = d.toPlace {
        content.body = word("askBody").replacingOccurrences(of: "{km}", with: km)
          .replacingOccurrences(of: "{from}", with: from).replacingOccurrences(of: "{to}", with: to)
      } else {
        content.body = word("askBodyShort").replacingOccurrences(of: "{km}", with: km)
      }
      content.categoryIdentifier = "drive-ask"
    }
    content.sound = .default
    content.threadIdentifier = "drives"
    // The app's own tap handler opens this (usePush in app/(app)/_layout.tsx).
    content.userInfo = ["url": "agentrunway:///money?view=mileage", "driveId": d.id]
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "drive-\(d.id)", content: content, trigger: nil))
  }

  private func removeNotification(_ id: String) {
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["drive-\(id)"])
  }

  /// A button on the notification. True when it was ours.
  func answered(_ response: UNNotificationResponse) -> Bool {
    guard let id = response.notification.request.content.userInfo["driveId"] as? String else { return false }
    start()
    switch response.actionIdentifier {
    case "drive-business":
      let text = (response as? UNTextInputNotificationResponse)?.userText ?? ""
      if !answer(id, "business", text: text), let d = drives.first(where: { $0.id == id }), d.answer == nil {
        // Nothing typed: ask again rather than lose it.
        notify(d)
      }
    case "drive-personal", "drive-not_my_car":
      answer(id, String(response.actionIdentifier.dropFirst("drive-".count)), text: nil)
    case "drive-not_showing":
      notShowing(id, ask: true)
    case let action where action.hasPrefix("drive-for-"):
      answer(id, "business", text: String(action.dropFirst("drive-for-".count)))
    default:
      return false // A tap: the app opens the Mileage screen.
    }
    return true
  }

  // MARK: - Answers and the app

  @discardableResult
  func answer(_ id: String, _ kind: String, text: String?) -> Bool {
    guard let i = drives.firstIndex(where: { $0.id == id }), ["business", "personal", "not_my_car"].contains(kind) else { return false }
    let words = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if kind == "business", words.isEmpty { return false }
    drives[i].answer = kind
    drives[i].answerText = kind == "business" ? String(words.prefix(500)) : nil
    drives[i].notified = true
    if kind != "business" {
      drives[i].start = nil
      drives[i].end = nil
      drives[i].fromPlace = nil
      drives[i].toPlace = nil
      drives[i].toNumber = nil
      drives[i].toStreet = nil
      drives[i].bookingId = nil
      drives[i].bookingAddress = nil
    } else if drives[i].placesDone {
      drives[i].start = nil
      drives[i].end = nil
    }
    removeNotification(id)
    saveDrives()
    changed()
    return true
  }

  func notShowing(_ id: String, ask: Bool) {
    guard let i = drives.firstIndex(where: { $0.id == id }), drives[i].answer == nil else { return }
    drives[i].bookingId = nil
    drives[i].bookingAddress = nil
    drives[i].notShowing = true
    drives[i].notified = !ask
    removeNotification(id)
    saveDrives()
    if ask { work() }
    changed()
  }

  /// What the server now has for a drive.
  func setSynced(_ id: String, _ state: String) {
    guard let i = drives.firstIndex(where: { $0.id == id }) else { return }
    drives[i].synced = state
    saveDrives()
  }

  /// Settled with the server: the phone forgets it.
  func remove(_ id: String) {
    drives.removeAll { $0.id == id }
    removeNotification(id)
    saveDrives()
  }

  /// Every showing on file, from the app.
  func setBookings(_ list: [Booking]) {
    start()
    guard started else { return }
    let known = Dictionary(bookings.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    bookings = list.map { b in
      guard let k = known[b.id], k.address == b.address else { return b }
      var kept = b
      kept.point = k.point
      kept.lookups = k.lookups
      return kept
    }
    DriveStore.save("bookings", bookings)
    if config.enabled { work() }
  }

  /// One showing, from the push that announces it.
  func addBooking(_ b: Booking) {
    start()
    guard started, config.enabled, !bookings.contains(where: { $0.id == b.id }) else { return }
    bookings.append(b)
    DriveStore.save("bookings", bookings)
    work()
  }

  var driving: Bool { detector.phase == .driving }

  var permission: (access: String, precise: Bool) {
    guard let manager else { return ("unknown", false) }
    let precise = manager.accuracyAuthorization == .fullAccuracy
    switch manager.authorizationStatus {
    case .authorizedAlways: return ("always", precise)
    case .authorizedWhenInUse: return ("whenInUse", precise)
    case .notDetermined: return ("notAsked", precise)
    default: return ("denied", precise)
    }
  }

  private func saveDrives() { DriveStore.save("drives", drives) }
  private func changed() { onChange?() }
}
