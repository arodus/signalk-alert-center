export interface GeneratedZone {
  name: string;
  lower?: number;
  upper?: number;
}
export interface UnitMetadata {
  path?: string;
  displayName?: string;
  zones?: { lower?: number; upper?: number; message?: string }[];
  generatedZone?: GeneratedZone;
  units?: string;
  displayUnits?: {
    category?: string;
    formula?: string;
    symbol?: string;
    targetUnit?: string;
  };
}
export function convertDisplayValue(formula: string, value: number): number;
export function displayZone(
  zone: { lower?: number; upper?: number },
  metadata?: UnitMetadata,
): { zone: { lower?: number; upper?: number }; units?: string };

export interface ConditionSample {
  condition?: {
    lower?: number;
    upper?: number;
    messageType?: "default" | "custom";
  };
  generatedZone?: GeneratedZone;
  units?: string;
  value?: number;
}
export function formatAlertCondition(
  sample: ConditionSample | undefined,
  metadata?: UnitMetadata,
  value?: number,
): string | undefined;

export function selectZone(
  zones: unknown,
  value: unknown,
  state: string,
):
  | { lower?: number; upper?: number; state: string; message?: string }
  | undefined;
