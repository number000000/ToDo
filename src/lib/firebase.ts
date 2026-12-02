import { initializeApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  signOut,
} from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';

const rawConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

export const isFirebaseConfigured = Boolean(
  rawConfig.apiKey &&
    !rawConfig.apiKey.includes('PASTE_YOUR') &&
    rawConfig.appId &&
    !rawConfig.appId.includes('PASTE_YOUR')
);

const firebaseConfig = isFirebaseConfigured
  ? rawConfig
  : {
      apiKey: rawConfig.apiKey || 'demo-api-key',
      authDomain: rawConfig.authDomain || 'demo-project.firebaseapp.com',
      projectId: rawConfig.projectId || 'demo-project',
      storageBucket: rawConfig.storageBucket || 'demo-project.firebasestorage.app',
      messagingSenderId: rawConfig.messagingSenderId || '000000000000',
      appId: rawConfig.appId || '1:000000000000:web:0000000000000000',
    };

const app = initializeApp(firebaseConfig);
export { app };
export const auth = getAuth(app);
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
  }),
});

export const signInWithEmail = (
  email: string,
  password: string
) => signInWithEmailAndPassword(auth, email, password);

export const signOutUser = () => signOut(auth);
