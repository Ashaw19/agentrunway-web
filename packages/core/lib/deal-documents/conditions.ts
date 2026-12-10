/**
 * Conditions of an Agreement of Purchase and Sale, as they shape a deal's
 * document checklist. Pure. Relative imports only (a Deno copy imports this).
 */
import type { DealCondition, DealConditionKind, DealConditionStatus } from "../../types/database";
import { DOC_TYPES, type DocTypeDef } from "./checklist";

export const DEAL_CONDITION_KINDS: readonly DealConditionKind[] = [
  "inspection", "financing", "insurance", "appraisal", "water", "septic",
  "wett", "radon", "condo_documents", "survey", "lawyer_review",
  "sale_of_buyer_property", "other",
];

export const CONDITION_KIND_LABELS: Record<DealConditionKind, string> = {
  inspection: "Home inspection",
  financing: "Financing",
  insurance: "Insurance",
  appraisal: "Appraisal",
  water: "Water test",
  septic: "Septic inspection",
  wett: "WETT inspection",
  radon: "Radon test",
  condo_documents: "Condo documents",
  survey: "Survey",
  lawyer_review: "Lawyer's review",
  sale_of_buyer_property: "Sale of buyer's property",
  other: "Other condition",
};

export const CONDITION_SUPPORTING_DOC: Partial<Record<DealConditionKind, string>> = {
  inspection: "home_inspection",
  financing: "mortgage_commitment",
  insurance: "insurance",
  appraisal: "appraisal",
  water: "water_test",
  septic: "septic_inspection",
  wett: "wett",
  radon: "radon",
  condo_documents: "estoppel_certificate",
  survey: "survey",
};

export type ConditionRow = {
  condition: DealCondition;
  supportingDocType: string | null;
  supportingPresent: boolean;
  deadlineLabel: string;
  status: DealConditionStatus;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-03-03" -> "Due 3 Mar 2026", from the string parts only. */
export function deadlineLabel(deadline: string | null): string {
  const m = deadline ? /^(\d{4})-(\d{2})-(\d{2})/.exec(deadline) : null;
  if (!m) return "No deadline found";
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return "No deadline found";
  return `Due ${Number(m[3])} ${month} ${m[1]}`;
}

export function conditionRows(conditions: DealCondition[], docTypesPresent: string[]): ConditionRow[] {
  const present = new Set(docTypesPresent);
  return [...conditions]
    .sort((a, b) => {
      if (a.deadline !== b.deadline) {
        if (a.deadline === null) return 1;
        if (b.deadline === null) return -1;
        return a.deadline < b.deadline ? -1 : 1;
      }
      return a.label.localeCompare(b.label);
    })
    .map((condition) => {
      const supportingDocType = CONDITION_SUPPORTING_DOC[condition.kind] ?? null;
      return {
        condition,
        supportingDocType,
        supportingPresent: supportingDocType !== null && present.has(supportingDocType),
        deadlineLabel: deadlineLabel(condition.deadline),
        status: condition.status,
      };
    });
}

/**
 * Once an APS has been read, its conditions replace the fixed Conditions
 * folder. A supporting doc that already sits in another folder (survey,
 * estoppel certificate) is made required in place rather than listed twice.
 */
export function applyConditionsToChecklist(
  items: DocTypeDef[],
  conditions: DealCondition[] | null,
): DocTypeDef[] {
  if (conditions === null) return items;
  const result = items.filter((i) => i.folder !== "conditions");
  const wanted = new Set<string>();
  for (const c of conditions) {
    const id = CONDITION_SUPPORTING_DOC[c.kind];
    if (id) wanted.add(id);
  }
  for (const id of wanted) {
    const at = result.findIndex((i) => i.id === id);
    if (at >= 0) {
      result[at] = { ...result[at], required: true };
      continue;
    }
    const def = DOC_TYPES.find((t) => t.id === id);
    if (def) result.push({ ...def, required: true });
  }
  return result;
}
