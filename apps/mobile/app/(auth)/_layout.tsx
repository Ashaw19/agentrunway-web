import { Stack } from "expo-router";

export default function AuthLayout() {
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        statusBarStyle: "light", // always the dark background below
        contentStyle: { backgroundColor: "#0A0A0F" },
      }}
    />
  );
}
