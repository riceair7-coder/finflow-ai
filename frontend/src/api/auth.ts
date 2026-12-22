import { apiClient } from './client'

export type UserRole = 'admin' | 'reviewer' | 'finance' | 'ceo' | 'member'

export const ROLE_LABEL: Record<UserRole, string> = {
  admin: '관리자',
  reviewer: '관재팀',
  finance: '재무팀',
  ceo: '사장님',
  member: '부서 담당자',
}

/** 전 부서 데이터를 보는 역할 (백엔드 sees_all 과 동일) */
export const seesAll = (role?: UserRole | null) => role === 'admin' || role === 'reviewer' || role === 'finance' || role === 'ceo'
export const isReviewerRole = (role?: UserRole | null) => role === 'admin' || role === 'reviewer'

export interface User {
  id: string
  email: string
  name?: string | null
  department_id?: string | null
  role: UserRole
  is_active: boolean
  last_login_at?: string | null
  created_at: string
  updated_at: string
  secondary_emails: string[]
}

export interface LoginResponse {
  access_token: string
  token_type: string
  user: User
}

export const authApi = {
  login: (email: string, password: string) =>
    apiClient.post<{ success: boolean; data: LoginResponse }>('/api/v1/auth/login', { email, password }),

  me: () =>
    apiClient.get<{ success: boolean; data: User }>('/api/v1/auth/me'),

  changePassword: (current_password: string, new_password: string) =>
    apiClient.post<{ success: boolean; data: { id: string } }>('/api/v1/auth/change-password', { current_password, new_password }),
}
