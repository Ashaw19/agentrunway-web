/** Asks before something typed is thrown away. */
import { Alert } from "react-native";
import { tCommon } from "./say";

export function confirmDiscard(onDiscard: () => void, title: string = tCommon("discard.title")): void {
  Alert.alert(title, undefined, [
    { text: tCommon("discard.keep"), style: "cancel" },
    { text: tCommon("discard.discard"), style: "destructive", onPress: onDiscard },
  ]);
}
