/** JSON wire types for mistl's dashboard Service API v1. */
export type Service = "ai" | "escrow";
export type ServiceAction = "infer" | "read" | "write";
export type AccessMode = "open" | "allowlist";
export type UsagePeriod = "day" | "month" | "total";

/** RFC3339 date/time, not a JavaScript Date. */
export type Timestamp = string;
/** Rust u64 represented as a JS number (only safe integers are supported). */
export type UInt64 = number;

/** Input limits; defaults to day, with no maximum for omitted/null fields. */
export interface LimitsInput {
  period?: UsagePeriod;
  max_requests?: UInt64 | null;
  max_output_chars?: UInt64 | null;
  max_stored_bytes?: UInt64 | null;
}

/** Serialized policy/token limits always contain all four fields. */
export interface Limits {
  period: UsagePeriod;
  max_requests: UInt64 | null;
  max_output_chars: UInt64 | null;
  max_stored_bytes: UInt64 | null;
}

export type ExpiryInput =
  | { expires_at?: Timestamp | null; ttl_secs?: never }
  | { expires_at?: never; ttl_secs: number };

export interface ServiceInfo {
  api: 1;
  did: string;
  node_id: string;
  services: Record<Service, { mode: AccessMode }>;
  require_token: boolean;
}

export interface AiUsageRow {
  account: string;
  node?: string;
  did?: string;
  token?: string;
  name?: string;
  cap?: string;
  period: UsagePeriod;
  period_start: Timestamp;
  requests: UInt64;
  output_chars: UInt64;
  limits: Limits;
}

export interface EscrowUsageRow {
  node: string;
  did: string | null;
  stored_bytes: UInt64;
  limit: UInt64 | null;
}

export interface Usage {
  ai: AiUsageRow[];
  escrow: EscrowUsageRow[];
}

export interface UsageEvent {
  seq: UInt64;
  at: Timestamp;
  service: Service;
  action: ServiceAction;
  op?: string;
  node?: string;
  did?: string;
  token?: string;
  caps?: string[];
  model?: string;
  requests: UInt64;
  output_chars?: UInt64;
}

export interface UsageEventsQuery {
  after?: UInt64;
  limit?: number;
}

export interface UsageEventsPage {
  events: UsageEvent[];
  next: UInt64;
  oldest: UInt64 | null;
  gap: boolean;
}

export type GrantInput = ExpiryInput & {
  note?: string | null;
  limits?: LimitsInput | null;
};

export interface Grant {
  service: Service;
  subject: string;
  expires_at: Timestamp | null;
  note: string | null;
  limits: Limits | null;
}

export interface DeleteGrantResult {
  removed: boolean;
}

export type CreateTokenInput = ExpiryInput & {
  name: string;
  models?: string[] | null;
  limits?: LimitsInput | null;
};

/** Unlike creation, null models/limits are invalid in a PATCH. */
export type UpdateTokenInput = ExpiryInput & {
  name?: string;
  models?: string[];
  limits?: LimitsInput;
};

export interface TokenInfo {
  id: string;
  name: string;
  hint: string;
  created_at: Timestamp;
  expires_at: Timestamp | null;
  revoked_at: Timestamp | null;
  last_used_at: Timestamp | null;
  models: string[];
  limits: Limits;
  scopes: ["infer"];
}

export interface CreateTokenResult {
  /** Secret, returned only at creation. */
  token: string;
  info: TokenInfo;
}

export type IssueCapabilityInput = ExpiryInput & {
  aud: string;
  service: Service;
  actions: ServiceAction[];
  resource?: string | null;
  limits?: LimitsInput;
  to?: string[];
  deliver?: boolean;
};

/** Signed wire JSON. Preserve it unchanged when passing it to the holder. */
export interface ServiceSignedCapability {
  t: "mistl-cap-v1";
  id: string;
  fromId: string;
  aud: string;
  svc: Service;
  act: ServiceAction[];
  res: string;
  /** Unix milliseconds (Rust i64). */
  nbf: number;
  exp: number;
  lim?: LimitsInput;
  to?: string[];
  prf?: ServiceSignedCapability;
  signature: string;
}

export interface IssueCapabilityResult {
  cap: ServiceSignedCapability;
  /** Delivery sent, not necessarily received. */
  delivered: boolean;
}

export interface IssuedCapability {
  cap: ServiceSignedCapability;
  revoked: boolean;
}

/** Presented entries are summaries, not signed wire objects. */
export interface PresentedCapability {
  node: string;
  did: string;
  cap: {
    id: string;
    fromId: string;
    aud: string;
    svc: Service;
    act: ServiceAction[];
    res: string;
    exp: number;
    lim: Limits | null;
  };
}

export interface RevokedCapability {
  id: string;
  /** Unix milliseconds (Rust i64). */
  exp: number;
  at: number;
}

export interface Capabilities {
  issued: IssuedCapability[];
  held: ServiceSignedCapability[];
  presented: PresentedCapability[];
  revoked: RevokedCapability[];
}

export interface RevokeCapabilityResult {
  revoked: boolean;
  broadcast: boolean;
}
