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
