import type { ContactDetails } from "./claimForm.types";

// Claims Portal wants a mobile number, so primaryPhone is included -- but it's never required
// locally; an empty value is sent through as-is and that's Claims Portal's call, not a local
// block (see mankrado.contract.ts). additionalPhone has no Claims Portal field of its own and is
// dropped so a stale saved value can't tag along unreviewed.
export function claimantContactForSubmission(contact: ContactDetails) {
  return {
    fullName: contact.fullName,
    primaryPhone: contact.primaryPhone,
    nationality: contact.nationality,
    email: contact.email,
    gpsAddress: contact.gpsAddress,
    residentialAddress: contact.residentialAddress,
  };
}
