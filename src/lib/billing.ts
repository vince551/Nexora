import { httpsCallable } from "firebase/functions";
import { firebaseConfigured, functions } from "./firebase";

type BillingCycle = "weekly" | "monthly" | "yearly";
interface CheckoutResponse {
  checkoutUrl: string;
  apiRef: string;
  message: string;
}

export async function createSubscriptionCheckout(billingCycle: BillingCycle): Promise<CheckoutResponse> {
  if (!firebaseConfigured) throw new Error("Connect Firebase before opening billing.");
  const callable = httpsCallable<{ billingCycle: BillingCycle }, CheckoutResponse>(
    functions,
    "createSubscriptionCheckout",
  );
  const result = await callable({ billingCycle });
  if (!result.data.checkoutUrl) throw new Error("The payment provider did not return a checkout URL.");
  return result.data;
}

export async function startOrganizationTrial(): Promise<{ planId: string; status: string; currentPeriodEnd: string }> {
  if (!firebaseConfigured) throw new Error("Connect Firebase before starting a trial.");
  const callable = httpsCallable<Record<string, never>, { planId: string; status: string; currentPeriodEnd: string }>(
    functions,
    "startOrganizationTrial",
  );
  const result = await callable({});
  return result.data;
}
