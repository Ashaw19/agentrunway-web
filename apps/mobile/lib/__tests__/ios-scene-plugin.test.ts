/**
 * plugins/with-ios-scene-lifecycle: since Expo SDK 58 the template adopts the
 * UIScene lifecycle iOS 27 needs; the plugin refuses a template that does not,
 * and raises old pod deployment targets for Xcode 27.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const plugin = require("../../plugins/with-ios-scene-lifecycle.js") as {
  checkAppDelegate: (s: string) => string;
  checkSceneManifest: (p: Record<string, unknown>) => Record<string, unknown>;
  raisePodDeploymentTarget: (s: string) => string;
};

const SCENE_MANIFEST = {
  UIApplicationSceneManifest: {
    UIApplicationSupportsMultipleScenes: false,
    UISceneConfigurations: {
      UIWindowSceneSessionRoleApplication: [
        { UISceneConfigurationName: "Default", UISceneDelegateClassName: "$(PRODUCT_MODULE_NAME).SceneDelegate" },
      ],
    },
  },
};

describe("with-ios-scene-lifecycle", () => {
  it("accepts an AppDelegate that leaves the window to the SceneDelegate", () => {
    const sdk58 = "reactNativeFactory = factory\n    return super.application(application, didFinishLaunchingWithOptions: launchOptions)";
    expect(plugin.checkAppDelegate(sdk58)).toBe(sdk58);
  });

  it("refuses an AppDelegate that creates the window itself", () => {
    const sdk54 = "window = UIWindow(frame: UIScreen.main.bounds)\n    factory.startReactNative(withModuleName: \"main\", in: window)";
    expect(() => plugin.checkAppDelegate(sdk54)).toThrow(/iOS 27/);
  });

  it("requires the scene manifest in Info.plist", () => {
    expect(plugin.checkSceneManifest(SCENE_MANIFEST)).toBe(SCENE_MANIFEST);
    expect(() => plugin.checkSceneManifest({})).toThrow(/UIApplicationSceneManifest/);
  });

  it("raises pod deployment targets once, after react_native_post_install", () => {
    const podfile = "    react_native_post_install(\n      installer,\n      :ccache_enabled => ccache_enabled?(podfile_properties),\n    )\n  end\n";
    const once = plugin.raisePodDeploymentTarget(podfile);
    expect(once).toContain("IPHONEOS_DEPLOYMENT_TARGET'] = '15.1'");
    expect(plugin.raisePodDeploymentTarget(once)).toBe(once);
    expect(() => plugin.raisePodDeploymentTarget("post_install do |installer|\nend\n")).toThrow(/Podfile/);
  });
});
