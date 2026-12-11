
import {
  assertCurrentSession,
  runSessionStorage
} from './sessionGuard';

async function storeGuardedSession(data, epoch) {
  return runSessionStorage(epoch, async () => {
    const entries = [
      ['accessToken', data.access_token],
      ['user', JSON.stringify(data)]
    ];

    if (data.refresh_token) {
      entries.push([
        'refreshToken', data.refresh_token
      ]);
    } else {
      await AsyncStorage.removeItem('refreshToken');
    }

    assertCurrentSession(epoch, true);
    await AsyncStorage.multiSet(entries);
  }, true);
}
/**
 * Defensive login helper — uses native fetch (no axios), wraps everything in
 * try/catch to prevent native crashes. Surfaces errors as plain strings so
 * they can be Alert'd without crashing on circular references.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_CONFIG } from '../config';

async function safeJSON(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function safeLogin(email, password, epoch) {
  assertCurrentSession(epoch, true);

  const url = `${API_CONFIG.BACKEND_URL}/api/auth/login`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ email, password }),
    });
  } catch (e) {
    throw new Error(
      `Cannot reach SAMSON server. Check internet, then try again.\n(${(e && e.message) || 'network error'})`
    );
  }

  const data = await safeJSON(response);

  if (!response.ok) {
    const detail = (data && data.detail) || `Server returned ${response.status}`;
    throw new Error(typeof detail === 'string' ? detail : 'Login failed');
  }

  if (!data || !data.access_token) {
    throw new Error('Server response missing access_token');
  }

  await storeGuardedSession(data, epoch);
  assertCurrentSession(epoch, true);

  return data;
}

export async function safeRegister(email, password, name, referralCode, epoch) {
  assertCurrentSession(epoch, true);

  const url = `${API_CONFIG.BACKEND_URL}/api/auth/register`;
  const payload = { email, password, name };
  if (referralCode && referralCode.trim()) {
    payload.referral_code = referralCode.trim().toUpperCase();
  }
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (e) {
    throw new Error(`Cannot reach SAMSON server. (${(e && e.message) || 'network error'})`);
  }
  const data = await safeJSON(response);
  if (!response.ok) {
    const detail = (data && data.detail) || `Server returned ${response.status}`;
    throw new Error(typeof detail === 'string' ? detail : 'Signup failed');
  }
  if (!data || !data.access_token) {
    throw new Error('Server response missing access_token');
  }
  await storeGuardedSession(data, epoch);
  assertCurrentSession(epoch, true);
  return data;
}
