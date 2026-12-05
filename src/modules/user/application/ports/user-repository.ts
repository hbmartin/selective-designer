import type { ApplicationResult } from '@/modules/kernel/application/result';
import type { UserId } from '@/modules/kernel/domain/ids';

import type {
  User,
  UserListPage,
  UserUpdateInput,
  UserUpdatePersistenceInput,
  UserUpdateSnapshot,
} from '../../domain/user';

export type UserListRepositoryOutcome = {
  type: 'user_listed';
  page: UserListPage;
};

export type UserGetRepositoryOutcome =
  | { type: 'user_found'; user: User }
  | { type: 'user_not_found' };

export type UserUpdateSnapshotRepositoryOutcome =
  | { type: 'user_update_snapshot_found'; snapshot: UserUpdateSnapshot }
  | { type: 'user_not_found' };

export type UserUpdateRepositoryOutcome =
  | { type: 'user_updated'; user: User }
  | { type: 'user_not_found' }
  | { type: 'user_duplicate' };

export interface UserRepository {
  list(input: {
    cursor?: UserId;
    limit: number;
    searchTerm: string;
  }): Promise<ApplicationResult<UserListRepositoryOutcome>>;
  getById(id: UserId): Promise<ApplicationResult<UserGetRepositoryOutcome>>;
  getUpdateSnapshot(
    id: UserId
  ): Promise<ApplicationResult<UserUpdateSnapshotRepositoryOutcome>>;
  update(
    id: UserId,
    input: UserUpdatePersistenceInput
  ): Promise<ApplicationResult<UserUpdateRepositoryOutcome>>;
}

export type { UserUpdateInput };
