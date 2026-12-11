/**
 * The expense category picker: a field that opens a short list of the expense
 * items (lib/expense-categories.ts). Shared by the receipt form (Money →
 * Expenses) and the morning list's receipt questions on the briefing. The
 * caller holds the value and whether the list is open.
 */

import { View, Text, ScrollView, Pressable } from "react-native";
import { ChevronDown } from "lucide-react-native";
import { useColors, Space, Radius, Type } from "@/lib/theme";
import { EXPENSE_CATEGORY_LABELS } from "@/lib/expense-categories";

const CATEGORIES = EXPENSE_CATEGORY_LABELS;

function categoryLabel(key: string | null): string {
  if (!key) return "Uncategorized";
  return CATEGORIES[key] ?? key;
}

export function CategoryPicker({
  category,
  setCategory,
  showCategories,
  setShowCategories,
}: {
  category: string;
  setCategory: (v: string) => void;
  showCategories: boolean;
  setShowCategories: (v: boolean) => void;
}) {
  const c = useColors();

  return (
    <View>
      <Text
        style={{
          ...Type.caption,
          color: c.textMuted,
          marginBottom: Space.xs,
          marginLeft: Space.xs,
        }}
      >
        Category
      </Text>
      <Pressable
        onPress={() => setShowCategories(!showCategories)}
        style={{
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
          paddingHorizontal: Space.lg,
          paddingVertical: Space.md,
          borderRadius: Radius.md,
          backgroundColor: c.card,
          borderWidth: 1.5,
          borderColor: showCategories ? c.primary : c.cardBorder,
          minHeight: 48,
        }}
      >
        <Text
          style={{
            ...Type.body,
            color: category ? c.text : c.textDim,
          }}
        >
          {category
            ? categoryLabel(category)
            : "Select category"}
        </Text>
        <ChevronDown size={18} color={c.textDim} />
      </Pressable>

      {showCategories && (
        <View
          style={{
            marginTop: Space.xs,
            borderRadius: Radius.md,
            backgroundColor: c.card,
            borderWidth: 1,
            borderColor: c.cardBorder,
            maxHeight: 200,
            overflow: "hidden",
          }}
        >
          <ScrollView nestedScrollEnabled>
            {Object.entries(CATEGORIES).map(([key, label]) => (
              <Pressable
                key={key}
                onPress={() => {
                  setCategory(key);
                  setShowCategories(false);
                }}
                style={({ pressed }) => ({
                  paddingHorizontal: Space.lg,
                  paddingVertical: Space.md,
                  borderBottomWidth: 1,
                  borderBottomColor: c.divider,
                  backgroundColor:
                    category === key
                      ? c.primaryDim
                      : pressed
                        ? c.primaryDim
                        : "transparent",
                })}
              >
                <Text
                  style={{
                    ...Type.body,
                    color:
                      category === key
                        ? c.primaryLight
                        : c.textSecondary,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      )}
    </View>
  );
}
