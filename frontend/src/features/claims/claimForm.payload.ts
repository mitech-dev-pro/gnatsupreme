import type { ContactDetails } from "./claimForm.types";

// Claims Portal requires a mobile number regardless of payment method, so primaryPhone is
// included. additionalPhone has no Claims Portal field of its own and is dropped so a stale
// saved value can't tag along unreviewed.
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
