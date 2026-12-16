/**
 * Your profile photo at the top of Today (your initials when none is saved):
 * opens You (settings), as the App Store and Music open your account from
 * your picture at the top. The photo is user_settings.avatar_url, the same
 * one the website's top bar shows.
 */
import { Pressable } from "react-native";
import { useRouter } from "expo-router";
import { Avatar } from "@/components/ui/Avatar";
import { useT } from "@/lib/useT";
import { NAV } from "@/lib/app-nav";

export function YouButton({ name, imageUrl }: { name: string; imageUrl?: string | null }) {
  const router = useRouter();
  const { t } = useT("profile");
  return (
    <Pressable
      onPress={() => router.push(NAV.you)}
      accessibilityRole="button"
      accessibilityLabel={t("you.open")}
      hitSlop={8}
      style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}
    >
      <Avatar name={name} size="sm" imageUrl={imageUrl} />
    </Pressable>
  );
}
