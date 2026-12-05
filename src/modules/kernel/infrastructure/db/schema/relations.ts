import { relations } from 'drizzle-orm';

import {
  account,
  authIdentity,
  user,
} from '@/modules/auth/infrastructure/drizzle/schema';

export const userRelations = relations(user, ({ many }) => ({
  accounts: many(account),
  identities: many(authIdentity),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const authIdentityRelations = relations(authIdentity, ({ one }) => ({
  user: one(user, {
    fields: [authIdentity.userId],
    references: [user.id],
  }),
}));
