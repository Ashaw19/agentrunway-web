/** Add a to-do to the Checklist: what, by when, and for which client if any. */
import { useState } from "react";
import { Alert, View } from "react-native";
import { useTranslation } from "react-i18next";
import { localISODate } from "@agent-runway/core/lib/local-date";
import { FIELD_LIMITS } from "@agent-runway/core/validation/input-guards";
import { useDataStore } from "@/stores/data-store";
import { Space } from "@/lib/theme";
import { ClientNameField } from "@/components/ClientNameField";
import { Button } from "@/components/ui/Button";
import { ChoicePills } from "@/components/ui/ChoicePills";
import { DateField } from "@/components/ui/DateField";
import { Input } from "@/components/ui/Input";
import { Sheet, useSheetDirty } from "@/components/ui/Sheet";

const PRIORITIES = ["normal", "high"] as const;

/** The form alone. The client's profile shows it in place, for that client. */
export function TaskFields({ onSaved, forClient }: { onSaved: () => void; forClient?: { id: string; name: string } }) {
  const { t } = useTranslation("common");
  const addTask = useDataStore((s) => s.addTask);
  const [today] = useState(() => localISODate());
  const [startTitle] = useState(() => (forClient ? t("todo.followUpWith", { name: forClient.name }) : ""));
  const [title, setTitle] = useState(startTitle);
  const [due, setDue] = useState(today);
  const [client, setClient] = useState<{ id: string | null; name: string }>(forClient ?? { id: null, name: "" });
  const [priority, setPriority] = useState<(typeof PRIORITIES)[number]>("normal");
  const [saving, setSaving] = useState(false);

  useSheetDirty(title !== startTitle || client.name.trim() !== (forClient?.name ?? "") || due !== today || priority !== "normal");

  const save = async () => {
    if (client.name.trim() && !client.id) {
      Alert.alert(t("todo.clientTitle"), t("todo.clientNotPicked"));
      return;
    }
    setSaving(true);
    const ok = await addTask({ title: title.trim().slice(0, FIELD_LIMITS.taskTitle), due_date: due, client_id: client.id, priority });
    setSaving(false);
    if (ok) onSaved(); // if not, a toast says why and what was typed stays
  };

  return (
    <View style={{ gap: Space.lg, paddingBottom: Space.lg }}>
      <Input label={t("todo.what")} value={title} onChange={setTitle} placeholder={t("todo.whatPlaceholder")} />
      <DateField label={t("todo.due")} value={due} onChange={(d) => setDue(d || today)} />
      {!forClient && (
        <ClientNameField
          label={t("todo.client")}
          value={client.name}
          onChange={(name) => setClient({ id: null, name })}
          onPick={setClient}
          placeholder={t("todo.clientPlaceholder")}
        />
      )}
      <ChoicePills
        label={t("todo.priority")}
        options={PRIORITIES.map((p) => ({ value: p, label: t(`todo.priorities.${p}`) }))}
        value={priority}
        onChange={setPriority}
      />
      <Button label={saving ? t("actions.saving") : t("actions.save")} onPress={save} loading={saving} disabled={!title.trim()} icon="checkmark" />
    </View>
  );
}

export function TaskSheet({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { t } = useTranslation("common");
  // Mounted only while open, so each one starts blank.
  return (
    <Sheet visible={visible} onClose={onClose} title={t("todo.title")} maxHeight="95%">
      {visible && <TaskFields onSaved={onClose} />}
    </Sheet>
  );
}
