// Starts the recorder at every launch and hears the notification buttons and
// the showing pushes, with or without React Native running.
import ExpoModulesCore
import ExpoNotifications
import UIKit
import UserNotifications

public class DriveTrackerAppDelegate: ExpoAppDelegateSubscriber {
  private let listener = DriveNotificationListener()

  public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    DriveRecorder.shared.start()
    NotificationCenterManager.shared.addDelegate(listener)
    return true
  }
}

private func onMain<T>(_ work: () -> T) -> T {
  Thread.isMainThread ? work() : DispatchQueue.main.sync(execute: work)
}

final class DriveNotificationListener: NotificationDelegate {
  // The manager calls the completion handler itself once every listener has answered.
  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    onMain { DriveRecorder.shared.answered(response) }
  }

  func didReceive(_ userInfo: [AnyHashable: Any], completionHandler: @escaping (UIBackgroundFetchResult) -> Void) -> Bool {
    guard let showing = userInfo["showing"] as? [String: Any],
          let id = showing["id"] as? String, let address = showing["address"] as? String,
          let start = showingTime(showing["startsAt"]), let end = showingTime(showing["endsAt"]) else { return false }
    onMain { DriveRecorder.shared.addBooking(Booking(id: id, address: address, startsAt: start, endsAt: end)) }
    completionHandler(.newData)
    return true
  }
}

/// "2026-12-20T17:00:00.000Z" or "2026-12-20T17:00:00+00:00", as seconds since 1970.
func showingTime(_ value: Any?) -> Double? {
  guard let text = value as? String else { return nil }
  let format = ISO8601DateFormatter()
  if let d = format.date(from: text) { return d.timeIntervalSince1970 }
  format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return format.date(from: text)?.timeIntervalSince1970
}
