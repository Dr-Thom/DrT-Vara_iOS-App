
import {
  sessionGeneration,
  isSessionChanging,
  assertCurrentSession,
  runSessionStorage
} from './sessionGuard';

import axios from 'axios';
import { API_CONFIG } from '../config';
import AsyncStorage from '@react-native-async-storage/async-storage';

const api = axios.create({
  baseURL: API_CONFIG.BACKEND_URL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Request interceptor to add auth token

api.interceptors.request.use(
  async config => {
    const cleanup =
      config._samsonCleanupEpoch !== undefined;

    if (cleanup) {
      const allowed = [["post","/api/auth/logout"],["delete","/api/users/push-token"]];

      if (
        !isSessionChanging() ||
        !allowed.some(([method, url]) =>
          method === config.method &&
          url === config.url)
      ) {
        throw new Error('Invalid session cleanup');
      }

      assertCurrentSession(
        config._samsonCleanupEpoch, true
      );

      config._samsonEpoch =
        config._samsonCleanupEpoch;

    } else {
      if (isSessionChanging()) {
        throw new Error(
          'Authentication change in progress'
        );
      }

      if (config._samsonEpoch === undefined) {
        config._samsonEpoch = sessionGeneration();
      }
    }

    config._samsonTransition = cleanup;

    const epoch = config._samsonEpoch;

    const token = await runSessionStorage(
      epoch,
      () => AsyncStorage.getItem('accessToken'),
      config._samsonTransition
    );

    assertCurrentSession(epoch, config._samsonTransition);

    if (token) {
      config.headers.Authorization = 'Bearer ' + token;
    } else if (config._retry) {
      throw new Error('Authentication session expired');
    }

    return config;
  },
  error => Promise.reject(error)
);

// Response interceptor for token refresh

const samsonRefreshJobs = new Map();

api.interceptors.response.use(
  response => {
    assertCurrentSession(
      response.config._samsonEpoch, true
    );
    return response;
  },

  async error => {
    const originalRequest = error.config;

    if (!originalRequest) throw error;

    const epoch = originalRequest._samsonEpoch;

    assertCurrentSession(epoch, true);

    if (
      originalRequest.url === '/api/withdrawal/request'
    ) {
      throw error;
    }

    if (
      error.response?.status !== 401 ||
      originalRequest._retry ||
      originalRequest._samsonTransition ||
      isSessionChanging()
    ) {
      throw error;
    }

    originalRequest._retry = true;

    let job = samsonRefreshJobs.get(epoch);

    if (!job) {
      job = (async () => {
        const refreshToken = await runSessionStorage(
          epoch,
          () => AsyncStorage.getItem('refreshToken')
        );

        if (!refreshToken) throw error;

        assertCurrentSession(epoch);

        const response = await axios.post(
          API_CONFIG.BACKEND_URL + '/api/auth/refresh',
          {},
          {
            headers: {
              Authorization: 'Bearer ' + refreshToken
            }
          }
        );

        assertCurrentSession(epoch);

        const token = response.data.access_token;

        if (!token) {
          throw new Error('Authentication refresh failed');
        }

        await runSessionStorage(
          epoch,
          () => AsyncStorage.setItem('accessToken', token)
        );

        return token;
      })();

      samsonRefreshJobs.set(epoch, job);
    }

    let access_token;

    try {
      access_token = await job;
    } finally {
      if (samsonRefreshJobs.get(epoch) === job) {
        samsonRefreshJobs.delete(epoch);
      }
    }

    assertCurrentSession(epoch);

    originalRequest.headers.Authorization =
      'Bearer ' + access_token;

    return api(originalRequest);
  }
);

export const authAPI = {
  login: async (email, password) => {
    const response = await api.post('/api/auth/login', { email, password });
    return response.data;
  },

  register: async (email, password, name, referralCode) => {
    const payload = { email, password, name };
    if (referralCode && referralCode.trim()) {
      payload.referral_code = referralCode.trim().toUpperCase();
    }
    const response = await api.post('/api/auth/register', payload);
    return response.data;
  },

  logout: async (epoch) => {
    const response = await api.post('/api/auth/logout', undefined, { _samsonCleanupEpoch: epoch });
    return response.data;
  },

  getMe: async () => {
    const response = await api.get('/api/auth/me');
    return response.data;
  },
};

export const referralsAPI = {
  getMe: async () => {
    const response = await api.get('/api/referrals/me');
    return response.data;
  },
  validate: async (code) => {
    const response = await api.get(`/api/referrals/validate/${encodeURIComponent(code)}`);
    return response.data;
  },
  getLeaderboard: async (period = 'month', limit = 10) => {
    const response = await api.get(`/api/referrals/leaderboard?period=${period}&limit=${limit}`);
    return response.data;
  },
  getChallenge: async () => {
    const response = await api.get('/api/referrals/challenge');
    return response.data;
  },
};

export const statsAPI = {
  totalPaidOut: async () => {
    const response = await api.get('/api/stats/total-paid-out');
    return response.data;
  },
  recentWithdrawals: async (limit = 10) => {
    const response = await api.get(`/api/stats/recent-withdrawals?limit=${limit}`);
    return response.data;
  },
};

export const usersAPI = {
  getMyStats: async () => {
    const response = await api.get('/api/users/me/stats');
    return response.data;
  },
  getDashboard: async () => {
    const response = await api.get('/api/users/me/dashboard');
    return response.data;
  },
  registerPushToken: async (pushToken, platform, timezone, epoch) => {
    assertCurrentSession(epoch);
    const response = await api.post('/api/users/push-token', {
      push_token: pushToken,
      platform,
      timezone,
    }, { _samsonEpoch: epoch });
    return response.data;
  },
  unregisterPushToken: async (epoch) => {
    const response = await api.delete('/api/users/push-token', { _samsonCleanupEpoch: epoch });
    return response.data;
  },
  claimAdReward: async (amount) => {
    const response = await api.post('/api/users/ad-reward', {
      network: 'admob',
      amount: amount ?? 1,
    });
    return response.data;
  },
};

export const tasksAPI = {
  getTasks: async () => {
    const response = await api.get('/api/tasks/');
    return response.data;
  },

  completeTask: async (taskId) => {
    const response = await api.post('/api/tasks/complete', { task_id: taskId });
    return response.data;
  },
};

export const withdrawalAPI = {
  requestWithdrawal: async (amount, method, details, requestId, expectedUserId) => {
    if (!requestId || !expectedUserId) {
      throw new Error('Withdrawal request ID required');
    }
    const response = await api.post('/api/withdrawal/request', {
      amount,
      method: method,
      account_details: details,
      request_id: requestId,
      expected_user_id: expectedUserId,
    });
    return response.data;
  },

  getHistory: async () => {
    const response = await api.get('/api/withdrawal/history');
    return response.data;
  },
};

export const offerwallAPI = {
  getAdgateUrl: async () => {
    const response = await api.get('/api/offerwall/url/adgate');
    return response.data;
  },
  getCpxUrl: async () => {
    const response = await api.get('/api/offerwall/url/cpx');
    return response.data;
  },
  getTransactions: async () => {
    const response = await api.get('/api/offerwall/me/transactions');
    return response.data;
  },
  health: async () => {
    const response = await api.get('/api/offerwall/health');
    return response.data;
  },
};


export default api;
