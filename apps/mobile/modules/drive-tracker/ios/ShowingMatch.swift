// Was the car parked at a showing confirmed by email, at about its time?
// Foundation only, so tests/main.swift can run it.
import Foundation

struct Booking: Codable, Equatable {
  var id: String
  var address: String
  var startsAt: Double
  var endsAt: Double
  /// The address on the map, when Apple found the exact house.
  var point: GeoPoint?
  var lookups = 0
}

enum ShowingMatch {
  static let early = 45 * 60.0
  static let late = 30 * 60.0
  static let atTheHouse = 250.0
  static let sameStreet = 1_500.0
  static let fewDoors = 30

  /// The showing a drive ended at, or nil. Two that fit: the one nearest in time.
  static func find(parked: GeoPoint, number: Int?, street: String?, at time: Double, in bookings: [Booking]) -> Booking? {
    bookings
      .filter { time >= $0.startsAt - early && time <= $0.endsAt + late }
      .filter { booking in
        let away = booking.point.map { parked.meters(to: $0) }
        if let away, away <= atTheHouse { return true }
        guard let number, let street, let here = streetName(street),
              let there = houseAndStreet(booking.address), there.street == here,
              abs(there.number - number) <= fewDoors else { return false }
        return away.map { $0 <= sameStreet } ?? true
      }
      .min { abs($0.startsAt - time) < abs($1.startsAt - time) }
  }

  /// "12 Sample Drive Saint John" is 12 and "sample".
  static func houseAndStreet(_ address: String) -> (number: Int, street: String)? {
    let parts = words(address)
    guard let first = parts.first, let number = Int(first.prefix { $0.isNumber }), number > 0,
          let street = streetName(parts.dropFirst().joined(separator: " ")) else { return nil }
    return (number, street)
  }

  /// The word that tells one street from another: "Rue Demo" and "Demo St" are "demo".
  static func streetName(_ street: String) -> String? {
    let kinds: Set<String> = ["rue", "chemin", "ch", "avenue", "av", "ave", "boulevard", "boul", "route", "rte", "allee", "the"]
    let parts = words(street).filter { !kinds.contains($0) }
    guard let first = parts.first else { return nil }
    guard first == "st" || first == "saint" || first == "ste" || first == "sainte" else { return first }
    return parts.count > 1 ? "st \(parts[1])" : nil
  }

  private static func words(_ text: String) -> [String] {
    text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_CA"))
      .lowercased()
      .replacingOccurrences(of: "'", with: "")
      .split { !$0.isLetter && !$0.isNumber }
      .map(String.init)
  }
}
