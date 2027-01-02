// What the recorder keeps on the phone: its settings, the emailed showings and
// the drives not yet settled with the server. Files of its own, readable after
// the first unlock, so a drive is recorded while the phone is locked.
// Everything here runs on the main queue.
import Foundation

struct StoredDrive: Codable {
  var id: String
  var startedAt: Double
  var endedAt: Double
  var km: Double
  /// Kept only until the drive is answered; never sent to the server.
  var start: GeoPoint?
  var end: GeoPoint?
  /// The unseen start, until the road's distance is known (DriveDetector.gap).
  var gap = 0.0
  var seen: GeoPoint?
  var fromPlace: String?
  var toPlace: String?
  var toNumber: Int?
  var toStreet: String?
  var placesDone = false
  /// The emailed showing it ended at.
  var bookingId: String?
  var bookingAddress: String?
  /// He said it wasn't a showing: don't match it again.
  var notShowing = false
  var notified = false
  /// business, personal or not_my_car.
  var answer: String?
  var answerText: String?
  /// What the server has: none, waiting or business.
  var synced = "none"
}

struct RecorderConfig: Codable {
  var enabled = false
  /// The notifications' words, sent by the app in the phone's language.
  var words: [String: String] = [:]
}

enum DriveStore {
  private static let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("drive-tracker", isDirectory: true)

  private static func url(_ name: String) -> URL { folder.appendingPathComponent("\(name).json") }

  /// False before the first unlock after a restart: the files are there but
  /// can't be read, and must not be written over.
  static var readable: Bool {
    let config = url("config")
    return !FileManager.default.fileExists(atPath: config.path) || (try? Data(contentsOf: config)) != nil
  }

  static func load<T: Decodable>(_ name: String, or empty: T) -> T {
    guard let data = try? Data(contentsOf: url(name)) else { return empty }
    return (try? JSONDecoder().decode(T.self, from: data)) ?? empty
  }

  static func save<T: Encodable>(_ name: String, _ value: T) {
    do {
      try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
      try JSONEncoder().encode(value).write(to: url(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      NSLog("[drives] save failed: \(name) \(error.localizedDescription)")
    }
  }

  static func clear() {
    try? FileManager.default.removeItem(at: folder)
  }
}
