// iOS 27 refuses to launch an app built with its SDK unless the app uses the
// UIScene lifecycle (crash in _UIApplicationEvaluateRuntimeIssueForNoScene-
// LifecycleAdoption at launch). Since Expo SDK 58 the prebuild template adopts
// it: SceneDelegate.swift creates the window and starts React Native, and
// Info.plist declares the scene. (On SDK 54 this plugin did that work itself.)
// This plugin now checks that the template still does, so a template change
// fails `expo prebuild` loudly instead of shipping an app that crashes on open.
//
// Xcode 27 also rejects pods that target below iOS 15, so their deployment
// target is raised.
const { withAppDelegate, withInfoPlist, withPodfile } = require("expo/config-plugins");

const SCENE_DELEGATE_CLASS = "$(PRODUCT_MODULE_NAME).SceneDelegate";
const MIN_POD_IOS = "15.1";

/**
 * The AppDelegate must leave the window to the SceneDelegate. A template that
 * creates the window in didFinishLaunching (the pre-SDK 58 shape) is refused.
 */
function checkAppDelegate(contents) {
  if (/window\s*=\s*UIWindow\(/.test(contents) || /startReactNative\(/.test(contents)) {
    throw new Error(
      "with-ios-scene-lifecycle: AppDelegate.swift creates the window itself, so the app " +
        "would not launch on iOS 27. Expo SDK 58's template leaves that to SceneDelegate.swift; " +
        "check the template and update this plugin.",
    );
  }
  return contents;
}

/** Info.plist must declare the scene and point it at SceneDelegate. */
function checkSceneManifest(infoPlist) {
  const configs = infoPlist?.UIApplicationSceneManifest?.UISceneConfigurations?.UIWindowSceneSessionRoleApplication;
  const ok = Array.isArray(configs) && configs.some((c) => c?.UISceneDelegateClassName === SCENE_DELEGATE_CLASS);
  if (!ok) {
    throw new Error(
      "with-ios-scene-lifecycle: Info.plist has no UIApplicationSceneManifest pointing at " +
        `${SCENE_DELEGATE_CLASS}, so the app would not launch on iOS 27. Check the Expo template.`,
    );
  }
  return infoPlist;
}

const POST_INSTALL_ANCHOR = "      :ccache_enabled => ccache_enabled?(podfile_properties),\n    )\n";

function raisePodDeploymentTarget(podfile) {
  if (podfile.includes("with-ios-scene-lifecycle")) return podfile;
  if (!podfile.includes(POST_INSTALL_ANCHOR)) {
    throw new Error("with-ios-scene-lifecycle: Podfile post_install no longer matches the Expo SDK 58 template.");
  }
  return podfile.replace(
    POST_INSTALL_ANCHOR,
    `${POST_INSTALL_ANCHOR}    # with-ios-scene-lifecycle: Xcode 27 only builds iOS ${MIN_POD_IOS}+ pod targets.
    installer.pods_project.targets.each do |t|
      t.build_configurations.each do |c|
        if c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'].to_f < ${MIN_POD_IOS}
          c.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '${MIN_POD_IOS}'
        end
      end
    end
`,
  );
}

function withIosSceneLifecycle(config) {
  config = withAppDelegate(config, (c) => {
    if (c.modResults.language !== "swift") {
      throw new Error("with-ios-scene-lifecycle: expected a Swift AppDelegate.");
    }
    c.modResults.contents = checkAppDelegate(c.modResults.contents);
    return c;
  });
  config = withInfoPlist(config, (c) => {
    c.modResults = checkSceneManifest(c.modResults);
    return c;
  });
  config = withPodfile(config, (c) => {
    c.modResults.contents = raisePodDeploymentTarget(c.modResults.contents);
    return c;
  });
  return config;
}

module.exports = withIosSceneLifecycle;
module.exports.checkAppDelegate = checkAppDelegate;
module.exports.checkSceneManifest = checkSceneManifest;
module.exports.raisePodDeploymentTarget = raisePodDeploymentTarget;
