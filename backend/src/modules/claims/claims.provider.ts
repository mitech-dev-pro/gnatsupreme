export type ClaimSubmissionInput = {
  idempotencyKey: string;
  member: {
    id: number;
    controllerId: string;
    fullName: string;
    // The Policy Holder's own phone number ("mobileNumber" on the wire) -- confirmed via live
    // testing (2026-12-06) to be distinct from claimantContact.primaryPhone. Blank, not omitted,
    // when the member has none on file.
    phone: string | null;
  };
  claimType: string;
  // claimantId: string;
  claimantType: string;
  claimantName: string;
  claimantIdType: string;
  claimantIdNumber: string;
  claimantContact: Record<string, unknown>;
  claimDetails: Record<string, unknown>;
  // The estimated benefit amount (activeBenefit()'s result at submission time) -- sent to Claims
  // Portal as "benefit" for every claim type, not a per-type field, so it lives alongside the
  // other shared fields rather than inside claimDetails.
  benefit?: string | null;
  // Confirmed via live testing (2026-12-06): the staff user who logged the claim (admins are the
  // only lodgers), sent as "administrator"/"adminMobileNumber". Blank phone, not omitted, when
  // the admin has none on file.
  administrator?: string | null;
  adminMobileNumber?: string | null;
  paymentMethod: string;
  paymentDetails: Record<string, unknown>;
  notes?: string | null;
  documents: { field: string; name: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> }[];
};

export type ClaimSubmissionResult = {
  externalClaimId: string;
  status: "SUBMITTED";
  externalStatus?: string;
  submittedAt?: Date;
};

export interface ClaimsProvider {
  readonly name: string;
  readonly mode: "HOSTED_FORM" | "API";
  isConfigured(): boolean;
  createSubmission(input: ClaimSubmissionInput): Promise<ClaimSubmissionResult>;
  history(staffId: string): Promise<ExternalClaim[]>;
  details(id: string | number): Promise<ExternalClaimDetails>;
}

export class ClaimsProviderUnavailableError extends Error {}
export type ExternalClaim = {
  id: string;
  staffId?: string;
  status?: string;
  submittedAt?: string;
  claimType?: string;
  claimNumber?: string;
  name?: string | null;
  claimDate?: string | null;
  amountPayable?: string | null;
};
export type ExternalClaimDetails = ExternalClaim & {
  claimNumber: string;
  name: string | null;
  claimDate: string | null;
  amountPayable: string | null;
  rejectReason: string | null;
};
export class ClaimsDeliveryError extends Error {
  constructor(
    public readonly outcome: "FAILED" | "UNKNOWN",
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
