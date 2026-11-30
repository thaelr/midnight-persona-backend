export type AuthMethod = 'email' | 'google' | 'telegram';

export interface WebIdentity {
  auth_user_id: string;
  is_anonymous: boolean;
  auth_methods?: AuthMethod[];
  verified_telegram_id?: string;
  display_name: string | null;
  locale: string | null;
}

export function verifiedMethods(identity?: WebIdentity): AuthMethod[] {
  return identity?.is_anonymous === false ? identity.auth_methods ?? [] : [];
}
