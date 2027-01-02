// Decides when a drive starts and ends, and how far it was, from location
// fixes alone. No CoreLocation here, so tests/main.swift can run it on a Mac
// with made-up drives.
//
//   parked    the GPS is off. iOS wakes the app when the phone leaves a 150 m
//             circle or has moved a good distance.
//   watching  the GPS is on for up to four minutes to see whether this is a drive.
//   driving   adding up the distance. Ends after five minutes with no driving.
//
// The route is never kept: a drive is its start, its end, its times and a total.
import Foundation

struct GeoPoint: Codable, Equatable {
  var lat: Double
  var lon: Double

  func meters(to other: GeoPoint) -> Double {
    let rad = Double.pi / 180
    let dLat = (other.lat - lat) * rad
    let dLon = (other.lon - lon) * rad
    let h = pow(sin(dLat / 2), 2) + cos(lat * rad) * cos(other.lat * rad) * pow(sin(dLon / 2), 2)
    return 2 * 6_371_000 * asin(min(1, sqrt(h)))
  }
}

/// One location reading. Times are seconds since 1970.
struct Fix: Codable, Equatable {
  var point: GeoPoint
  /// Metres, 0 or more.
  var accuracy: Double
  /// Metres a second; below zero when not known.
  var speed: Double
  var time: Double
}

struct FinishedDrive: Equatable {
  var startedAt: Double
  var endedAt: Double
  var meters: Double
  var start: GeoPoint
  var end: GeoPoint
  /// The part before the GPS came on, counted in `meters` as a straight line
  /// from `start` to `seen`. The recorder swaps it for the road's distance.
  var gap: Double
  var seen: GeoPoint
}

struct DriveDetector: Codable {
  enum Phase: String, Codable { case parked, watching, driving }

  enum Event: Equatable {
    /// Turn the GPS on.
    case watch
    /// Turn the GPS off and wait to be woken.
    case rest
    case finished(FinishedDrive)
  }

  static let goodAccuracy = 50.0
  /// 22 km/h on two readings in a row starts a drive.
  static let startSpeed = 6.0
  /// 16 km/h keeps one going.
  static let keepSpeed = 4.5
  static let watchSeconds = 240.0
  static let stopSeconds = 300.0
  /// After the last driving speed, the seconds still counted as parking.
  static let parkingSeconds = 30.0
  /// A drive this long without a reading ended where it was last seen.
  static let lostSeconds = 600.0
  static let shortestDrive = 500.0
  static let wakeMeters = 150.0
  /// How far from the parked car a drive can first be noticed and still start at the car.
  static let farthestStart = 3_000.0
  static let stepMeters = 10.0
  static let impossibleSpeed = 70.0
  /// Closer readings than this are too near each other to work out a speed from.
  static let paceSeconds = 5.0

  private struct Drive: Codable {
    var startedAt: Double
    var start: GeoPoint
    var meters: Double
    var last: Fix
    var lastDriving: Double
    /// The reading a missing speed is worked out from.
    var paced: Fix
    var gap: Double
    var seen: GeoPoint
  }

  private(set) var phase = Phase.parked
  /// Where the car was last parked.
  private(set) var car: GeoPoint?
  /// Where the phone was when the GPS went off.
  private(set) var me: GeoPoint?
  private var carSince: Double?
  private var watchSince = 0.0
  private var lastTime = 0.0
  private var recent: [Fix] = []
  private var drive: Drive?

  /// iOS says the phone left the circle around where it was.
  mutating func wake(at now: Double) -> [Event] {
    guard phase == .parked else { return [] }
    phase = .watching
    watchSince = now
    recent = []
    return [.watch]
  }

  mutating func add(_ fix: Fix) -> [Event] {
    guard fix.time > lastTime else { return [] }
    lastTime = fix.time
    switch phase {
    case .parked:
      guard let me else {
        if fix.accuracy > Self.goodAccuracy { return wake(at: fix.time) }
        self.me = fix.point
        if car == nil { setCar(fix.point, at: fix.time) }
        // The circle to wake from goes around here.
        return [.rest]
      }
      return me.meters(to: fix.point) > max(Self.wakeMeters, fix.accuracy) ? wake(at: fix.time) : []
    case .watching:
      if fix.accuracy <= Self.goodAccuracy {
        let speed = speed(of: fix, after: recent.last { fix.time - $0.time >= Self.paceSeconds })
        let fast = speed >= Self.startSpeed
        if fast, let before = recent.last, before.speed >= Self.startSpeed, fix.time - before.time <= 60 {
          startDrive(before, fix)
          return []
        }
        recent.append(Fix(point: fix.point, accuracy: fix.accuracy, speed: speed, time: fix.time))
        if recent.count > 300 { recent.removeFirst() }
      }
      return tick(at: fix.time)
    case .driving:
      count(fix)
      return tick(at: fix.time)
    }
  }

  /// Called every few seconds while the GPS is on: readings can stop coming.
  mutating func tick(at now: Double) -> [Event] {
    switch phase {
    case .parked:
      return []
    case .watching:
      guard now - watchSince >= Self.watchSeconds else { return [] }
      if let here = recent.last?.point {
        me = here
        if car == nil { setCar(here, at: now) }
      }
      recent = []
      phase = .parked
      return [.rest]
    case .driving:
      guard let drive, now - drive.lastDriving >= Self.stopSeconds else { return [] }
      return finish(drive)
    }
  }

  /// The app was closed and is running again.
  mutating func resume(at now: Double) -> [Event] {
    if phase == .driving, let drive, now - lastTime > Self.lostSeconds { return finish(drive) }
    let events = tick(at: now)
    return events.isEmpty && phase != .parked ? [.watch] : events
  }

  // MARK: - Steps

  private mutating func setCar(_ point: GeoPoint, at time: Double) {
    car = point
    carSince = time
  }

  private func speed(of fix: Fix, after before: Fix?) -> Double {
    if fix.speed >= 0 { return fix.speed }
    guard let before, fix.time - before.time >= Self.paceSeconds else { return 0 }
    // A move smaller than the reading's own error is no move: parked, the dot wanders.
    let moved = before.point.meters(to: fix.point)
    return moved > fix.accuracy ? moved / (fix.time - before.time) : 0
  }

  /// The GPS comes on after the car has left. The missing start is a straight
  /// line from where the car was parked, so it is a little short, never long.
  private mutating func startDrive(_ before: Fix, _ fix: Fix) {
    let seen = recent + [fix]
    var startedAt = before.time
    var start = before.point
    var from = seen.count - 2
    var gap = 0.0
    if let car, let nearest = seen.indices.min(by: { car.meters(to: seen[$0].point) < car.meters(to: seen[$1].point) }) {
      let distance = car.meters(to: seen[nearest].point)
      if distance <= Self.farthestStart {
        start = car
        from = nearest
        gap = distance
        startedAt = max(seen[nearest].time - distance / 8.3, carSince ?? 0)
      }
    }
    var meters = gap
    var last = seen[from]
    for next in seen[from...] where last.point.meters(to: next.point) >= Self.stepMeters {
      meters += last.point.meters(to: next.point)
      last = next
    }
    drive = Drive(startedAt: startedAt, start: start, meters: meters, last: last, lastDriving: fix.time, paced: fix, gap: gap, seen: seen[from].point)
    recent = []
    phase = .driving
  }

  private mutating func count(_ fix: Fix) {
    guard var drive, fix.accuracy <= Self.goodAccuracy else { return }
    let step = drive.last.point.meters(to: fix.point)
    let seconds = max(fix.time - drive.last.time, 1)
    guard step / seconds <= Self.impossibleSpeed else { return }
    if speed(of: fix, after: drive.paced) >= Self.keepSpeed { drive.lastDriving = fix.time }
    if fix.time - drive.paced.time >= Self.paceSeconds { drive.paced = fix }
    // Parked and walking away from the car: not part of the drive.
    guard fix.time - drive.lastDriving <= Self.parkingSeconds else { return }
    // Steps no bigger than the reading's own error are the dot wandering.
    if step > max(Self.stepMeters, fix.accuracy) {
      drive.meters += step
      drive.last = fix
    }
    self.drive = drive
  }

  private mutating func finish(_ done: Drive) -> [Event] {
    drive = nil
    phase = .parked
    me = done.last.point
    setCar(done.last.point, at: done.last.time)
    guard done.meters >= Self.shortestDrive else { return [.rest] }
    return [.rest, .finished(FinishedDrive(
      startedAt: min(done.startedAt, done.last.time), endedAt: done.last.time,
      meters: done.meters, start: done.start, end: done.last.point, gap: done.gap, seen: done.seen
    ))]
  }
}
