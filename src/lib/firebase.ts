import { initializeApp, getApps } from "firebase/app";
import { getAuth } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getFunctions } from "firebase/functions";

// Keep the dashboard renderable in preview deployments where Firebase environment
// variables have not been configured yet. These placeholders are never used for
// authentication or data access because firebaseConfigured remains false.
const firebaseEnv = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const firebaseConfigured = Boolean(
  firebaseEnv.apiKey && firebaseEnv.projectId && firebaseEnv.appId,
);

const config = {
  apiKey: firebaseEnv.apiKey || "preview-only-not-a-real-api-key",
  authDomain: firebaseEnv.authDomain || "localhost",
  projectId: firebaseEnv.projectId || "nexora-preview",
  storageBucket: firebaseEnv.storageBucket || "nexora-preview.invalid",
  messagingSenderId: firebaseEnv.messagingSenderId || "000000000000",
  appId: firebaseEnv.appId || "1:000000000000:web:preview-only",
};

const app = getApps().length ? getApps()[0] : initializeApp(config);

export const auth = getAuth(app);
export const db = getFirestore(app);
export const functions = getFunctions(
  app,
  import.meta.env.VITE_FIREBASE_FUNCTIONS_REGION || "us-central1",
);
