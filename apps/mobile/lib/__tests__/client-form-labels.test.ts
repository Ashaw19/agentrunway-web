import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable" }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock("lucide-react-native", () => ({ ChevronDown: "i", ChevronRight: "i" }));
vi.mock("@/lib/theme", () => ({ useColors: () => ({}), Space: {}, Radius: {}, Type: {}, FontWeight: {} }));
vi.mock("@/components/ui/Input", () => ({ Input: "Input" }));
vi.mock("@/components/ui/ChoicePills", () => ({ ChoicePills: "ChoicePills" }));

import { EMPTY_CLIENT_FORM, buildClientPayload, changedLabelsOnly } from "../../components/ClientFormFields";

describe("family, friend and client on the phone's form", () => {
  it("a new person carries what was picked", () => {
    expect(buildClientPayload({ ...EMPTY_CLIENT_FORM, personal_circle: "family", is_client: "yes" })).toMatchObject({ personal_circle: "family", is_client: true });
    expect(buildClientPayload(EMPTY_CLIENT_FORM)).toMatchObject({ personal_circle: null, is_client: false });
  });

  it("an edit never saves back a label that wasn't touched: the phone's copy may be old", () => {
    const untouched = changedLabelsOnly(buildClientPayload(EMPTY_CLIENT_FORM), {});
    expect(untouched).not.toHaveProperty("personal_circle");
    expect(untouched).not.toHaveProperty("is_client");
    const changed = changedLabelsOnly(buildClientPayload(EMPTY_CLIENT_FORM), { personal_circle: "friend", is_client: false });
    expect(changed).toMatchObject({ personal_circle: null });
    expect(changed).not.toHaveProperty("is_client");
  });
});
