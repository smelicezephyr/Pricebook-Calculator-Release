/**
 * The cost inputs of a bulk reprice. A price is calculated only from amounts ServiceTitan actually returned:
 * anything missing or unreadable is reported as a problem and never stands in as zero.
 */
type Result = { value: number } | { problem: string };
type Link = { skuId: number; qty: Result };

export interface CostCatalog {
  materials: Map<number, Result>;
  equipment: Map<number, { cost: Result; materials: Link[]; problem?: string }>;
}

const isAmount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** An absent quantity means one, as it always has. An explicit zero, a negative or a non-number is not guessed at. */
function quantity(v: unknown): Result {
  if (v === undefined || v === null) return { value: 1 };
  return isAmount(v) && v > 0 ? { value: v } : { problem: "an invalid quantity" };
}

/** A positive primary vendor cost wins, as ServiceTitan's "Cost" column shows it; otherwise the material's own cost. */
function materialCost(material: any): Result {
  const vendor = material.primaryVendor?.primarySubAccount?.cost;
  if (vendor !== undefined && vendor !== null && !isAmount(vendor)) return { problem: "a primary vendor cost that is not a number" };
  if (isAmount(vendor) && vendor > 0) return { value: vendor };
  return isAmount(material.cost) ? { value: material.cost } : { problem: "no readable cost" };
}

function equipmentEntry(equipment: any): { cost: Result; materials: Link[]; problem?: string } {
  const cost: Result = isAmount(equipment.cost) ? { value: equipment.cost } : { problem: "no readable cost" };
  const shapes: Array<[unknown, "skuId" | "id"]> = [[equipment.equipmentMaterials, "skuId"], [equipment.materials, "id"]];
  if (shapes.some(([list]) => list !== undefined && list !== null && !Array.isArray(list))) {
    return { cost, materials: [], problem: "linked materials that are not a list" };
  }
  const [list, key] = shapes.find(([l]) => Array.isArray(l) && l.length > 0) ?? [[], "skuId"];
  return { cost, materials: (list as any[]).map((link) => ({ skuId: link?.[key], qty: quantity(link?.quantity) })) };
}

export function buildCostCatalog(materials: any[], equipment: any[]): CostCatalog {
  return {
    materials: new Map(materials.map((m) => [m.id, materialCost(m)])),
    equipment: new Map(equipment.map((e) => [e.id, equipmentEntry(e)])),
  };
}

/** Why these services can't be priced from this catalog at all, or null. */
export function emptyCatalogReferenced(services: any[], catalog: CostCatalog): "material" | "equipment" | null {
  const linked = (service: any, key: string): any[] => (Array.isArray(service[key]) ? service[key] : []);
  if (catalog.equipment.size === 0 && services.some((s) => linked(s, "serviceEquipment").length > 0)) return "equipment";
  if (catalog.materials.size === 0 && (services.some((s) => linked(s, "serviceMaterials").length > 0)
    || Array.from(catalog.equipment.values()).some((e) => e.materials.length > 0))) return "material";
  return null;
}

/** Material and equipment cost of one service, or everything that keeps it from being known. */
export function resolveServiceCosts(service: any, catalog: CostCatalog):
  { materialsCost: number; equipmentCost: number; problems: null } | { problems: string[] } {
  const problems = new Set<string>();
  let materialsCost = 0;
  let equipmentCost = 0;

  /** ServiceTitan lists what is linked; null or an empty list means nothing is. */
  const links = (key: "serviceMaterials" | "serviceEquipment", kind: string): any[] => {
    const list = service[key];
    if (Array.isArray(list)) return list;
    if (list !== null) problems.add(list === undefined ? `${kind} links were not returned` : `${kind} links are not a list`);
    return [];
  };
  const read = (result: Result, subject: string): number => {
    if ("value" in result) return result.value;
    problems.add(`${subject} has ${result.problem}`);
    return 0;
  };
  const addMaterial = (skuId: number, qty: Result, times: number) => {
    if (!isId(skuId)) return void problems.add("a material link has no identifier");
    const cost = catalog.materials.get(skuId);
    if (!cost) return void problems.add(`material ${skuId} is not in the material catalog`);
    materialsCost += read(cost, `material ${skuId}`) * read(qty, `the link to material ${skuId}`) * times;
  };

  for (const link of links("serviceMaterials", "material")) addMaterial(link?.skuId, quantity(link?.quantity), 1);
  for (const link of links("serviceEquipment", "equipment")) {
    const skuId = link?.skuId;
    if (!isId(skuId)) { problems.add("an equipment link has no identifier"); continue; }
    const equipment = catalog.equipment.get(skuId);
    if (!equipment) { problems.add(`equipment ${skuId} is not in the equipment catalog`); continue; }
    const qty = read(quantity(link.quantity), `the link to equipment ${skuId}`);
    equipmentCost += read(equipment.cost, `equipment ${skuId}`) * qty;
    if (equipment.problem) problems.add(`equipment ${skuId} has ${equipment.problem}`);
    for (const material of equipment.materials) addMaterial(material.skuId, material.qty, qty);
  }

  return problems.size > 0 ? { problems: Array.from(problems) } : { materialsCost, equipmentCost, problems: null };
}
