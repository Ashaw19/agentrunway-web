/**
 * New Brunswick deal document checklist. Pure data plus three small helpers.
 * Which documents a deal file should hold, by side and property kind.
 */

export type DealFolder =
  | "client_agency"
  | "property"
  | "offers"
  | "conditions"
  | "money"
  | "closing"
  | "showings";

export const DEAL_FOLDERS: { id: DealFolder; label: string }[] = [
  { id: "client_agency", label: "Client and agency" },
  { id: "property", label: "Property" },
  { id: "offers", label: "Offers" },
  { id: "conditions", label: "Conditions" },
  { id: "money", label: "Money" },
  { id: "closing", label: "Closing" },
  { id: "showings", label: "Showings and feedback" },
];

export type ChecklistSide = "listing" | "buyer" | "both";

export interface DocTypeDef {
  id: string;
  label: string;
  folder: DealFolder;
  sides: ChecklistSide[];
  when?: "rural" | "condo" | "new_construction";
  required: boolean;
}

export const OTHER_DOC_TYPE = "other";

const L: ChecklistSide[] = ["listing"];
const B: ChecklistSide[] = ["buyer"];
const LB: ChecklistSide[] = ["listing", "buyer"];

function d(
  folder: DealFolder,
  id: string,
  label: string,
  sides: ChecklistSide[],
  opts: { when?: DocTypeDef["when"]; required?: boolean } = {},
): DocTypeDef {
  return {
    id,
    label,
    folder,
    sides,
    ...(opts.when ? { when: opts.when } : {}),
    required: opts.required ?? true,
  };
}

const OPT = { required: false };

export const DOC_TYPES: DocTypeDef[] = [
  d("client_agency", "working_with_realtor", "Working with a REALTOR® form", LB),
  d("client_agency", "listing_agreement", "Listing Agreement", L),
  d("client_agency", "mere_posting_agreement", "Mere Posting Listing Agreement", L, OPT),
  d("client_agency", "seller_fee_agreement", "Seller fee agreement", L, OPT),
  d("client_agency", "buyer_agency_agreement", "Buyer Agency Agreement", B),
  d("client_agency", "dual_agency_agreement", "Dual Agency Agreement", LB, OPT),
  d("client_agency", "interest_disclosure", "Interest disclosure (s.38)", LB, OPT),
  d("client_agency", "fintrac_id", "FINTRAC identification record", LB),
  d("client_agency", "fintrac_third_party_pep", "FINTRAC third-party and PEP checks", LB),

  d("property", "rpds", "Residential Property Disclosure Statement", L),
  d("property", "mls_data_sheet", "MLS® data sheet", L),
  d("property", "planet_printout", "SNB PLANET printout (PID, assessment)", LB),
  d("property", "survey", "Survey or surveyor's certificate", LB, OPT),
  d("property", "items_list", "Items included or excluded", LB, OPT),
  d("property", "well_record", "Well record", LB, { when: "rural", required: false }),
  d("property", "oil_tank", "Oil tank details", LB, { when: "rural", required: false }),
  d("property", "estoppel_certificate", "Estoppel Certificate (Form 14)", LB, { when: "condo" }),
  d("property", "condo_declaration_bylaws", "Condo declaration, bylaws and rules", LB, { when: "condo" }),
  d("property", "condo_financials", "Condo budget, reserve fund study and minutes", LB, { when: "condo", required: false }),
  d("property", "builder_agreement", "Builder purchase agreement", LB, { when: "new_construction" }),
  d("property", "new_home_warranty", "New home warranty certificate", LB, { when: "new_construction", required: false }),

  d("offers", "offer", "Offer or counter-offer", LB),
  d("offers", "aps", "Agreement of Purchase and Sale", LB),
  d("offers", "amendment", "Amendment", LB, OPT),

  d("conditions", "fulfillment_waiver", "Fulfillment and/or Waiver", LB),
  d("conditions", "home_inspection", "Home inspection report", B, OPT),
  d("conditions", "appraisal", "Appraisal", B, OPT),
  d("conditions", "mortgage_commitment", "Mortgage commitment", B, OPT),
  d("conditions", "insurance", "Insurance binder", B, OPT),
  d("conditions", "water_test", "Water potability test", LB, { when: "rural" }),
  d("conditions", "septic_inspection", "Septic inspection", LB, { when: "rural", required: false }),
  d("conditions", "wett", "WETT inspection", LB, { when: "rural", required: false }),
  d("conditions", "radon", "Radon test", LB, { when: "rural", required: false }),

  d("money", "deposit_receipt", "Deposit receipt", LB),
  d("money", "fintrac_receipt_of_funds", "FINTRAC receipt of funds record", LB, OPT),
  d("money", "sales_record_sheet", "Sales record / trade record sheet", LB),
  d("money", "commission_statement", "Commission statement", LB),

  d("closing", "lawyer_contact", "Lawyer details", LB, OPT),
  d("closing", "statement_of_adjustments", "Statement of adjustments", LB, OPT),
  d("closing", "closing_confirmation", "Closing confirmation", LB, OPT),

  d("showings", "showing_feedback", "Showing feedback", L, OPT),
];

export function sideFromDeal(side: "buyer" | "seller" | "both"): ChecklistSide {
  return side === "seller" ? "listing" : side;
}

export function checklistFor(opts: {
  side: ChecklistSide;
  rural: boolean;
  condo: boolean;
  newConstruction: boolean;
}): DocTypeDef[] {
  const wanted: ChecklistSide[] = opts.side === "both" ? ["listing", "buyer"] : [opts.side];
  return DOC_TYPES.filter((t) => {
    if (!t.sides.some((s) => wanted.includes(s))) return false;
    if (t.when === "rural") return opts.rural;
    if (t.when === "condo") return opts.condo;
    if (t.when === "new_construction") return opts.newConstruction;
    return true;
  });
}

export function checklistStatus(
  items: DocTypeDef[],
  docTypesPresent: string[],
  notNeeded: string[],
): { item: DocTypeDef; status: "present" | "missing" | "not_needed" }[] {
  const present = new Set(docTypesPresent);
  const skip = new Set(notNeeded);
  const folderOrder = DEAL_FOLDERS.map((f) => f.id);
  return [...items]
    .sort(
      (a, b) =>
        folderOrder.indexOf(a.folder) - folderOrder.indexOf(b.folder) ||
        DOC_TYPES.indexOf(a) - DOC_TYPES.indexOf(b),
    )
    .map((item) => ({
      item,
      status: present.has(item.id) ? "present" : skip.has(item.id) ? "not_needed" : "missing",
    }));
}

export function docTypeLabel(id: string): string {
  if (id === OTHER_DOC_TYPE) return "Other";
  return DOC_TYPES.find((t) => t.id === id)?.label ?? id;
}
