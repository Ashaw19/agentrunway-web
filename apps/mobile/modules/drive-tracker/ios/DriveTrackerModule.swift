// The app's side of the recorder (modules/drive-tracker/index.ts).
import ExpoModulesCore
import UIKit

public class DriveTrackerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DriveTracker")
    Events("onChange")

    OnCreate {
      DispatchQueue.main.async {
        DriveRecorder.shared.onChange = { [weak self] in self?.sendEvent("onChange") }
      }
    }

    AsyncFunction("getStatus") { () -> [String: Any] in
      let recorder = DriveRecorder.shared
      let permission = recorder.permission
      return [
        "enabled": recorder.config.enabled,
        "access": permission.access,
        "precise": permission.precise,
        "backgroundRefresh": UIApplication.shared.backgroundRefreshStatus == .available,
        "driving": recorder.driving,
      ]
    }.runOnQueue(.main)

    AsyncFunction("setEnabled") { (on: Bool) in
      DriveRecorder.shared.setEnabled(on)
    }.runOnQueue(.main)

    AsyncFunction("askPermission") {
      DriveRecorder.shared.askPermission()
    }.runOnQueue(.main)

    AsyncFunction("setWords") { (words: [String: String]) in
      DriveRecorder.shared.setWords(words)
    }.runOnQueue(.main)

    AsyncFunction("getDrives") { () -> [[String: Any?]] in
      DriveRecorder.shared.drives.map { d in
        [
          "id": d.id,
          "startedAt": d.startedAt * 1000,
          "endedAt": d.endedAt * 1000,
          "km": d.km,
          "fromPlace": d.fromPlace,
          "toPlace": d.toPlace,
          "placesDone": d.placesDone,
          "bookingId": d.bookingId,
          "bookingAddress": d.bookingAddress,
          "answer": d.answer,
          "answerText": d.answerText,
          "synced": d.synced,
        ]
      }
    }.runOnQueue(.main)

    AsyncFunction("setBookings") { (list: [[String: String]]) in
      DriveRecorder.shared.setBookings(list.compactMap { b in
        guard let id = b["id"], let address = b["address"],
              let start = showingTime(b["startsAt"]), let end = showingTime(b["endsAt"]) else { return nil }
        return Booking(id: id, address: address, startsAt: start, endsAt: end)
      })
    }.runOnQueue(.main)

    AsyncFunction("answer") { (id: String, kind: String, text: String?) -> Bool in
      DriveRecorder.shared.answer(id, kind, text: text)
    }.runOnQueue(.main)

    AsyncFunction("notShowing") { (id: String) in
      DriveRecorder.shared.notShowing(id, ask: false)
    }.runOnQueue(.main)

    AsyncFunction("setSynced") { (id: String, state: String) in
      DriveRecorder.shared.setSynced(id, state)
    }.runOnQueue(.main)

    AsyncFunction("remove") { (id: String) in
      DriveRecorder.shared.remove(id)
    }.runOnQueue(.main)

    AsyncFunction("clear") {
      DriveRecorder.shared.clear()
    }.runOnQueue(.main)
  }
}
