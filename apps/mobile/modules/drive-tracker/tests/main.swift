// Made-up drives through the detector and the showing match. Run by
// apps/mobile/lib/__tests__/drive-detector.test.ts (swiftc, then this).
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String, line: Int = #line) {
  if !ok { failures += 1; print("FAILED line \(line): \(what)") }
}

/// Metres east and north of a made-up spot.
let origin = GeoPoint(lat: 45.0, lon: -66.0)
func at(_ east: Double, _ north: Double = 0) -> GeoPoint {
  GeoPoint(lat: origin.lat + north / 111_195, lon: origin.lon + east / (111_195 * cos(origin.lat * .pi / 180)))
}

struct Run {
  var detector = DriveDetector()
  var now = 1_000_000.0
  var east = 0.0
  var drives: [FinishedDrive] = []
  var events: [DriveDetector.Event] = []

  mutating func take(_ new: [DriveDetector.Event]) {
    events += new
    for case .finished(let d) in new { drives.append(d) }
  }
  mutating func fix(speed: Double, accuracy: Double = 8, north: Double = 0) {
    take(detector.add(Fix(point: at(east, north), accuracy: accuracy, speed: speed, time: now)))
  }
  mutating func move(_ meters: Double, at speed: Double, reportSpeed: Bool = true, accuracy: Double = 8) {
    var left = meters
    while left > 0 {
      now += 1; east += speed; left -= speed
      fix(speed: reportSpeed ? speed : -1, accuracy: accuracy)
    }
  }
  mutating func wait(_ seconds: Double, fixes: Bool = true) {
    let end = now + seconds
    while now < end {
      now += 1
      if fixes { fix(speed: 0) } else { take(detector.tick(at: now)) }
    }
  }
  mutating func park() { fix(speed: 0); now += 3_600 }
  mutating func wake() { take(detector.wake(at: now)) }
  /// Saved to disk and read back, as when iOS closes the app.
  mutating func restart() {
    let data = try! JSONEncoder().encode(detector)
    detector = try! JSONDecoder().decode(DriveDetector.self, from: data)
    take(detector.resume(at: now))
  }
}

func close(_ a: Double, _ b: Double, within: Double) -> Bool { abs(a - b) <= within }

// An ordinary drive, noticed 300 m after leaving: the start and its km are filled in from the parked spot.
do {
  var r = Run(); r.park()
  check(r.events == [.rest], "the first reading sets the parked spot")
  r.east = 300; r.wake()
  check(r.detector.phase == .watching, "leaving the circle turns the GPS on")
  r.move(5_000, at: 14)
  check(r.detector.phase == .driving, "driving")
  r.wait(120); check(r.drives.isEmpty, "a two minute stop is not the end")
  r.move(3_000, at: 20); r.wait(400)
  check(r.drives.count == 1, "one drive")
  if let d = r.drives.first {
    check(close(d.meters, 8_300, within: 60), "km: \(d.meters)")
    check(d.start == at(0), "starts at the parked car")
    check(close(d.gap, 300, within: 20) && d.seen.meters(to: at(300)) < 20, "the part not seen is marked: \(d.gap)")
    check(d.end.meters(to: at(r.east)) < 25, "ends where it stopped")
    check(r.now - d.endedAt > 290, "ended when it stopped, not when noticed")
    check(d.startedAt < d.endedAt - 400, "start time is before the GPS came on")
  }
  check(r.detector.phase == .parked, "GPS off again")
  // The next drive starts from the new spot.
  r.now += 3_600; let spot = r.east; r.east += 250; r.wake(); r.move(2_000, at: 12); r.wait(400)
  check(r.drives.count == 2 && r.drives[1].start.meters(to: at(spot)) < 25, "second drive starts at the first one's end")
}

// Walking around after parking adds nothing, and a walk is never a drive.
do {
  var r = Run(); r.park(); r.east = 200; r.wake(); r.move(2_000, at: 13)
  let stop = r.east
  r.move(350, at: 1.4); r.wait(60)
  check(r.drives.count == 1 && r.drives[0].end.meters(to: at(stop)) < 60, "the walk from the car is left out")
  check(r.drives.first.map { close($0.meters, 2_200, within: 80) } ?? false, "and adds no km")
  var w = Run(); w.park(); w.east = 200; w.wake(); w.move(450, at: 1.6)
  check(w.drives.isEmpty && w.detector.phase == .parked, "a walk turns the GPS back off")
  check(w.detector.car == at(0), "the car is still where it was parked")
}

// Walks back to the car, then drives: counted from the car, not from where the walk began.
do {
  var r = Run(); r.park(); r.east = -200; r.wake(); r.move(200, at: 1.5); r.move(4_000, at: 14); r.wait(400)
  check(r.drives.count == 1 && close(r.drives[0].meters, 4_000, within: 80), "km from the car: \(r.drives.first?.meters ?? 0)")
}

// Moving the car in a parking lot is not a trip.
do {
  var r = Run(); r.park(); r.east = 160; r.wake(); r.move(150, at: 8); r.wait(400)
  check(r.drives.isEmpty && r.detector.phase == .parked, "under half a km is dropped")
}

// Poor readings don't start a drive or add km; a wild jump is ignored.
do {
  var r = Run(); r.park(); r.wake(); r.move(900, at: 15, accuracy: 400)
  check(r.detector.phase != .driving, "poor readings never start a drive")
  var j = Run(); j.park(); j.wake(); j.move(2_000, at: 14)
  let real = j.east; j.east += 40_000; j.now += 1; j.fix(speed: 14); j.east = real
  j.move(1_000, at: 14); j.wait(400)
  check(j.drives.count == 1 && close(j.drives[0].meters, 3_000, within: 80), "jump ignored: \(j.drives.first?.meters ?? 0)")
}

// Readings with no speed still work.
do {
  var r = Run(); r.park(); r.east = 100; r.wake()
  for _ in 0..<60 { r.now += 5; r.east += 70; r.fix(speed: -1) }
  r.wait(400, fixes: false)
  check(r.drives.count == 1 && close(r.drives[0].meters, 4_300, within: 80), "worked out from distance: \(r.drives.first?.meters ?? 0)")
}

// A reading a second with no speed: a drive, and a dot wandering while parked is not.
do {
  var r = Run(); r.park(); r.east = 100; r.wake()
  r.move(4_000, at: 14, reportSpeed: false)
  check(r.detector.phase == .driving, "a drive without speeds")
  let stop = r.east
  for i in 0..<330 { r.now += 1; r.east = stop + (i % 7 < 3 ? 25 : -15); r.fix(speed: -1, accuracy: 40) }
  check(r.drives.count == 1 && close(r.drives[0].meters, 4_100, within: 120), "ends though the dot wanders: \(r.drives.first?.meters ?? 0)")
  var p = Run(); p.park(); p.east = 155; p.wake()
  let spot = p.east
  for i in 0..<230 { p.now += 1; p.east = spot + (i % 9 < 4 ? 30 : -18); p.fix(speed: -1, accuracy: 48) }
  check(p.detector.phase != .driving, "a wandering dot is not a drive")
}

// Readings stop (underground parking): the clock ends the drive.
do {
  var r = Run(); r.park(); r.wake(); r.move(3_000, at: 14); r.wait(310, fixes: false)
  check(r.drives.count == 1, "ends without readings")
}

// iOS closes the app on the way: a short gap carries on, a long one ends at the last place seen.
do {
  var r = Run(); r.park(); r.wake(); r.move(3_000, at: 14)
  r.now += 120; r.east += 1_500; r.restart()
  check(r.events.last == .watch, "GPS back on after a restart")
  r.move(2_000, at: 14); r.wait(400)
  check(r.drives.count == 1 && close(r.drives[0].meters, 6_500, within: 80), "gap joined: \(r.drives.first?.meters ?? 0)")
  var l = Run(); l.park(); l.wake(); l.move(3_000, at: 14); let last = l.now
  l.now += 7_200; l.restart()
  check(l.drives.count == 1 && l.drives[0].endedAt <= last, "a long gap ends the drive when it was last seen")
}

// Noticed a long way from the parked car: no guessing at the part missed.
do {
  var r = Run(); r.park(); r.east = 9_000; r.wake(); r.move(2_000, at: 14); r.wait(400)
  check(r.drives.count == 1 && r.drives[0].meters < 2_100, "starts where it was noticed: \(r.drives.first?.meters ?? 0)")
}

// A far reading wakes it; the same spot again does not.
do {
  var r = Run(); r.park(); r.fix(speed: -1, accuracy: 30)
  check(r.detector.phase == .parked, "same place, still parked")
  r.now += 5; r.east = 900; r.fix(speed: -1, accuracy: 1_400)
  check(r.detector.phase == .parked, "a vague reading within its own error is not a move")
  r.now += 5; r.fix(speed: -1, accuracy: 300)
  check(r.detector.phase == .watching, "a real move wakes it")
}

// Showings.
let noon = 2_000_000.0
func booking(_ id: String, _ address: String, _ start: Double = noon, point: GeoPoint? = nil) -> Booking {
  Booking(id: id, address: address, startsAt: start, endsAt: start + 1_800, point: point)
}
func match(_ b: [Booking], _ time: Double = noon, number: Int? = nil, street: String? = nil) -> String? {
  ShowingMatch.find(parked: at(0), number: number, street: street, at: time, in: b)?.id
}
check(match([booking("a", "12 Sample Drive Saint John", point: at(120))]) == "a", "parked near the house")
check(match([booking("a", "12 Sample Drive Saint John", point: at(600))]) == nil, "not near it")
check(match([booking("a", "12 Sample Drive Saint John")], number: 14, street: "Sample Dr") == "a", "a few doors down, house not on the map")
check(match([booking("a", "12 Sample Drive Saint John", point: at(9_000))], number: 14, street: "Sample Dr") == nil, "same street name in another town")
check(match([booking("a", "12 Sample Drive Saint John")], number: 140, street: "Sample Dr") == nil, "far down the street")
check(match([booking("a", "12 Sample Drive Saint John")]) == nil, "no street known")
check(match([booking("a", "1 A St", point: at(0))], noon - 46 * 60) == nil, "too early")
check(match([booking("a", "1 A St", point: at(0))], noon - 44 * 60) == "a", "early")
check(match([booking("a", "1 A St", point: at(0))], noon + 59 * 60) == "a", "late")
check(match([booking("a", "1 A St", point: at(0))], noon + 61 * 60) == nil, "too late")
check(match([booking("a", "1 A St", noon - 1_800, point: at(0)), booking("b", "2 A St", point: at(0))]) == "b", "the nearest in time")
check(ShowingMatch.houseAndStreet("12A Rue Démo, Edmundston")?.street == "demo", "French street")
check(ShowingMatch.houseAndStreet("12-3 St. Sample Ave")?.number == 12, "unit")
check(ShowingMatch.streetName("St. James St") == "st james" && ShowingMatch.streetName("Saint James Street") == "st james", "saints")
check(ShowingMatch.houseAndStreet("Lot on Sample Road") == nil, "no number")

print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
