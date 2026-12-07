// One-off idempotent migration for existing Atlas users:
// 1. Lowercases stored emails (required before/with deploy so indexed lowercase lookups match every account).
// 2. Replaces broken third-party default avatar URLs with local /avatars/*.avif paths.
// 3. Reports case-only email collisions (e.g. Foo@x.com vs foo@x.com); pass --merge-duplicates
//    to merge tracking history & karma into the primary account and delete the duplicate(s).
//
// Run:
//   node --env-file-if-exists=.env scripts/migrateUsers.js
//   node --env-file-if-exists=.env scripts/migrateUsers.js --merge-duplicates
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import User from '../models/userSchema.js';
import { addKarma } from '../utils/karmaUtils.js';
import { utcDayKey } from '../domain/workoutSession.js';
import { getDefaultAvatar, LEGACY_BROKEN_AVATARS } from '../utils/profileUtils.js';

export const pickPrimaryAccount = (accounts, cleanEmail) =>
  accounts.toSorted((a, b) => {
    const aExact = a.email === cleanEmail ? 1 : 0;
    const bExact = b.email === cleanEmail ? 1 : 0;
    if (aExact !== bExact) return bExact - aExact;
    const karmaDiff = (b.awards?.karmaPoints ?? 0) - (a.awards?.karmaPoints ?? 0);
    if (karmaDiff !== 0) return karmaDiff;
    return new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime();
  })[0];

export const mergeDuplicateIntoPrimary = (primary, duplicate) => {
  const extraKarma = duplicate.awards?.karmaPoints ?? 0;
  if (extraKarma > 0) addKarma(primary, extraKarma);

  for (const dupWorkout of duplicate.progressTracking ?? []) {
    let targetWorkout = primary.progressTracking.find((w) => Number(w.workoutId) === Number(dupWorkout.workoutId));
    if (!targetWorkout) {
      primary.progressTracking.push({
        workoutId: Number(dupWorkout.workoutId),
        startDate: dupWorkout.startDate,
        endDate: dupWorkout.endDate,
        progress: [],
      });
      targetWorkout = primary.progressTracking.at(-1);
    }

    for (const dupDay of dupWorkout.progress ?? []) {
      const dayKey = utcDayKey(dupDay.day);
      let targetDay = targetWorkout.progress.find((d) => utcDayKey(d.day) === dayKey);
      if (!targetDay) {
        targetWorkout.progress.push({ day: dupDay.day, exercisesOfTheDay: [] });
        targetDay = targetWorkout.progress.at(-1);
      }

      const existingIds = new Set(targetDay.exercisesOfTheDay.map((e) => Number(e.exerciseId)));
      for (const ex of dupDay.exercisesOfTheDay ?? []) {
        if (!existingIds.has(Number(ex.exerciseId))) {
          targetDay.exercisesOfTheDay.push(ex);
          existingIds.add(Number(ex.exerciseId));
        }
      }
    }
  }
};

const normalizeUser = (user, cleanEmail) => {
  let dirty = false;
  if (cleanEmail && cleanEmail !== user.email) {
    user.email = cleanEmail;
    dirty = true;
  }
  if (!user.avatar || LEGACY_BROKEN_AVATARS.has(user.avatar)) {
    user.avatar = getDefaultAvatar(user.gender);
    dirty = true;
  }
  return dirty;
};

export const runMigration = async ({ UserModel = User, mergeDuplicates = false, log = console } = {}) => {
  const users = await UserModel.find();
  const byEmail = Object.groupBy(users, (u) => u.email?.trim().toLowerCase() ?? '');

  let updated = 0;
  let merged = 0;
  let conflicts = 0;
  let skipped = 0;

  for (const [cleanEmail, group] of Object.entries(byEmail)) {
    if (!cleanEmail) continue;

    if (group.length > 1) {
      const primary = pickPrimaryAccount(group, cleanEmail);
      const duplicates = group.filter((u) => u !== primary);
      log.warn(`Email case collision for "${cleanEmail}" (${group.length} accounts):`);
      for (const u of group) {
        log.warn(
          `  - id=${u._id} email="${u.email}" username="${u.username}" karma=${u.awards?.karmaPoints ?? 0} lastLogin=${u.awards?.lastLogin ?? 'never'}${u === primary ? ' [primary]' : ''}`,
        );
      }

      if (mergeDuplicates) {
        try {
          for (const dup of duplicates) {
            mergeDuplicateIntoPrimary(primary, dup);
          }
          normalizeUser(primary, cleanEmail);
          // Save merged primary before deleting duplicates so a save failure never loses data
          await primary.save();
          updated += 1;
          for (const dup of duplicates) {
            await UserModel.deleteOne({ _id: dup._id });
            merged += 1;
          }
        } catch (err) {
          skipped += 1;
          log.error(`Skipped merge for "${cleanEmail}" (primary ${primary._id}): ${err.code ?? err.message}`);
        }
      } else {
        conflicts += duplicates.length;
        // Still fix avatar (and email if already canonical) on the primary without risking E11000
        if (normalizeUser(primary, primary.email === cleanEmail ? cleanEmail : null)) {
          try {
            await primary.save();
            updated += 1;
          } catch (err) {
            skipped += 1;
            log.error(`Skipped primary ${primary._id} (${err.code ?? err.message})`);
          }
        }
      }
      continue;
    }

    const [user] = group;
    if (normalizeUser(user, cleanEmail)) {
      try {
        await user.save();
        updated += 1;
      } catch (err) {
        skipped += 1;
        log.error(`Skipped user ${user._id} (${err.code ?? err.message})`);
      }
    }
  }

  log.log(`Migration complete. Updated ${updated}, merged ${merged}, conflicts ${conflicts}, skipped ${skipped}.`);
  if (conflicts > 0) {
    log.warn('Re-run with --merge-duplicates to merge conflicting accounts into their primary account.');
  }
  return { updated, merged, conflicts, skipped };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mergeDuplicates = process.argv.includes('--merge-duplicates');
  mongoose.set('sanitizeFilter', true);
  await mongoose.connect(process.env.mongoDBURI);
  try {
    await runMigration({ mergeDuplicates });
  } finally {
    await mongoose.disconnect();
  }
}
