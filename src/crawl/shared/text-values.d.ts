// Types for text-values.js. Load with loadShared("text-values").
export interface TextValuesApi {
  readonly TABLE: { readonly password: string; readonly email: string; readonly other: string };
  valueFor(props: Record<string, unknown> | null | undefined): string;
}
