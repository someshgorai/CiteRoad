import { z } from 'zod';

export const userRoleSchema = z.enum(['admin', 'engineer', 'head_office']);

export type UserRole = z.infer<typeof userRoleSchema>;

export interface AccessContext {
  userId: number;
  role: UserRole;
  packages: string[];
}

export interface UserProfile {
  id: number;
  email: string;
  name: string;
  role: UserRole;
  packages: string[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      accessContext?: AccessContext;
      user?: UserProfile;
    }
  }
}
