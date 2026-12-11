
import {
  sessionGeneration,
  beginSessionChange,
  finishSessionChange,
  isCurrentSession,
  isSessionChanging,
  assertCurrentSession,
  runSessionStorage
} from '../services/sessionGuard';

import React, { createContext, useState, useContext, useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { authAPI } from '../services/api';
import { registerForPushNotifications, unregisterPushNotifications } from '../services/notifications';

let credentialRecoveryPending = false;
const RECOVERY_KEY = 'samsonCredentialRecovery';

function beginRecoverableSessionChange() {
  if (isSessionChanging() && !credentialRecoveryPending) {
    throw new Error('Authentication change in progress');
  }
  credentialRecoveryPending = false;
  return beginSessionChange();
}

async function clearSessionCredentials(epoch) {
  try {
    await runSessionStorage(epoch, async () => {
      try {
        await AsyncStorage.setItem(RECOVERY_KEY, '1');
      } catch {
        // Still attempt credential removal.
      }

      await AsyncStorage.multiRemove([
        'accessToken', 'refreshToken', 'user'
      ]);

      await AsyncStorage.removeItem(RECOVERY_KEY);
    }, true);

    credentialRecoveryPending = false;

  } catch {
    if (isCurrentSession(epoch)) {
      credentialRecoveryPending = true;
    }
    throw new Error(
      'Credential cleanup failed. Please retry signing in.'
    );
  }
}

const AuthContext = createContext({});

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    checkAuth();
  }, []);

  const checkAuth = async () => {
    let epoch = sessionGeneration();

    if (isSessionChanging()) return;

    try {
      let state;

      try {
        state = await runSessionStorage(epoch, async () => {
          const pending = await AsyncStorage.getItem(RECOVERY_KEY);
          return {
            pending,
            token: pending ? null :
              await AsyncStorage.getItem('accessToken')
          };
        });
      } catch (error) {
        if (isCurrentSession(epoch) && !isSessionChanging()) {
          epoch = beginRecoverableSessionChange();
          credentialRecoveryPending = true;
          setUser(null);
        }
        throw error;
      }

      assertCurrentSession(epoch);

      if (state.pending) {
        epoch = beginRecoverableSessionChange();
        setUser(null);
        await clearSessionCredentials(epoch);
        finishSessionChange(epoch);
        return;
      }

      const token = state.token;

      assertCurrentSession(epoch);

      if (!token) {
        setUser(null);
        return;
      }

      const userData = await authAPI.getMe();

      assertCurrentSession(epoch);
      setUser(userData);
      registerForPushNotifications(epoch).catch(() => {});

    } catch (error) {
      if (
        isCurrentSession(epoch) &&
        !isSessionChanging()
      ) {
        console.warn('Authentication check failed');
        setUser(null);
      }
    } finally {
      if (isCurrentSession(epoch)) {
        setLoading(false);
      }
    }
  };

  const changeAuthentication = async (operation) => {
    const epoch = beginRecoverableSessionChange();

    setUser(null);

    const clearCredentials = () =>
      clearSessionCredentials(epoch);

    try {
      await clearCredentials();

      const data = await operation(epoch);

      assertCurrentSession(epoch, true);

      finishSessionChange(epoch);
      setUser(data);

      Promise.resolve().then(() => {
        if (isCurrentSession(epoch) && !isSessionChanging()) {
          return registerForPushNotifications(epoch);
        }
      }).catch(() => {});

      return data;

    } catch (error) {
      if (isCurrentSession(epoch)) {
        await clearCredentials();
        finishSessionChange(epoch);
        setUser(null);
      }

      throw error;

    } finally {
      if (isCurrentSession(epoch)) {
        setLoading(false);
      }
    }
  };

  const login = async (email, password) => {
    const { safeLogin } = require('../services/safeAuth');

    return changeAuthentication(
      epoch => safeLogin(email, password, epoch)
    );
  };

  const register = async (email, password, name, referralCode) => {
    const { safeRegister } = require('../services/safeAuth');

    return changeAuthentication(
      epoch => safeRegister(
        email, password, name, referralCode, epoch
      )
    );
  };

  const logout = async () => {
    const epoch = beginRecoverableSessionChange();

    // Logout session protected
    setUser(null);

    try {
      try {
        await unregisterPushNotifications(epoch);
      } catch {
        // Remote notification cleanup is best-effort.
      }

      try {
        await authAPI.logout(epoch);
      } catch {
        console.warn('Remote logout failed');
      }

      await clearSessionCredentials(epoch);

      assertCurrentSession(epoch, true);
      finishSessionChange(epoch);

    } finally {
      if (isCurrentSession(epoch)) {
        setLoading(false);
      }
    }
  };

  const refreshUser = async () => {
    await checkAuth();
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
