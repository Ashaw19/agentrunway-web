/**
 * Sheet — Bottom sheet modal with handle bar, title, and close button.
 * Theme-aware, keyboard-avoiding.
 *
 * With something typed (`dirty`, or a form inside calling useSheetDirty), the
 * close button and a tap outside ask before throwing it away. Toasts show on
 * the sheet too: iOS draws a sheet over the whole app, the app's own toast
 * included, so a confirmation or an error was never seen (found 2026-12-18).
 */

import React, { createContext, useCallback, useContext, useEffect, useRef } from "react";
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useColors, Space, Radius, Type } from "@/lib/theme";
import { sheetMaxHeight } from "@/lib/sheet-height";
import { confirmDiscard } from "@/lib/confirm-discard";
import { tCommon } from "@/lib/say";
import Toast from "@/components/Toast";

const ReportDirty = createContext<(dirty: boolean) => void>(() => {});

/** For a form inside a Sheet: while `dirty`, closing the sheet asks first. */
export function useSheetDirty(dirty: boolean): void {
  const report = useContext(ReportDirty);
  useEffect(() => {
    report(dirty);
    return () => report(false);
  }, [dirty, report]);
}

interface SheetProps {
  visible: boolean;
  onClose: () => void;
  /**
   * Called once the sheet has finished closing (React Native calls it on iOS
   * only). Lets another sheet open after this one: iOS shows one modal at a
   * time (lib/score-sheets.ts).
   */
  onDismiss?: () => void;
  title?: string;
  /** Something typed here would be lost by closing: ask first. */
  dirty?: boolean;
  maxHeight?: number | `${number}%`;
  children: React.ReactNode;
}

export function Sheet({ visible, onClose, onDismiss, title, dirty = false, maxHeight, children }: SheetProps) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  // In points, from the window: a percentage here resolved against a wrapper
  // with no height and cut short sheets off (lib/sheet-height.ts).
  const { height: windowHeight } = useWindowDimensions();
  const formDirty = useRef(false);
  const report = useCallback((d: boolean) => { formDirty.current = d; }, []);
  const requestClose = () => {
    if (dirty || formDirty.current) confirmDiscard(onClose);
    else onClose();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={requestClose}
      onDismiss={onDismiss}
      statusBarTranslucent
    >
      <View style={[styles.backdrop, { backgroundColor: c.overlay }]}>
        {/* Tap backdrop to close */}
        <Pressable style={styles.backdropPress} onPress={requestClose} />

        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : "height"}
          style={styles.kavWrapper}
        >
          <View
            style={[
              {
                backgroundColor: c.bgElevated,
                borderTopLeftRadius: Radius.xxl,
                borderTopRightRadius: Radius.xxl,
                paddingBottom: Math.max(insets.bottom, Space.xxxl),
                maxHeight: sheetMaxHeight(windowHeight, maxHeight),
              },
            ]}
          >
            {/* Handle bar */}
            <View style={styles.handleRow}>
              <View
                style={[
                  styles.handle,
                  { backgroundColor: c.textFaint },
                ]}
              />
            </View>

            {/* Header */}
            {title && (
              <View style={styles.header}>
                <Text
                  style={[Type.h3, { color: c.text, flex: 1 }]}
                  numberOfLines={1}
                >
                  {title}
                </Text>
                <Pressable
                  onPress={requestClose}
                  hitSlop={Space.sm}
                  accessibilityRole="button"
                  accessibilityLabel={tCommon("nav.close")}
                  style={[
                    styles.closeBtn,
                    { backgroundColor: c.divider },
                  ]}
                >
                  <Ionicons name="close" size={18} color={c.textMuted} />
                </Pressable>
              </View>
            )}

            {/* Content — scrollable to prevent overflow on smaller screens */}
            <ScrollView
              style={styles.content}
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              bounces={false}
            >
              <ReportDirty.Provider value={report}>{children}</ReportDirty.Provider>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
        <Toast />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdropPress: {
    flex: 1,
  },
  kavWrapper: {
    justifyContent: "flex-end",
  },
  handleRow: {
    alignItems: "center",
    paddingTop: Space.sm,
    paddingBottom: Space.xs,
  },
  handle: {
    width: 36,
    height: 4,
    borderRadius: Radius.sm,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: Space.xl,
    paddingTop: Space.md,
    paddingBottom: Space.lg,
    gap: Space.md,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: Radius.pill,
    alignItems: "center",
    justifyContent: "center",
  },
  content: {
    paddingHorizontal: Space.xl,
  },
});

export default Sheet;
