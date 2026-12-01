import { NextRequest, NextResponse } from 'next/server';
import { ensureAdminInitialized, getDb } from '@/lib/server/firebase-admin';
import { verifyAuthentication } from '@/lib/auth-middleware';
import { hasServerPermissionForUser } from '@/lib/server/permissions';
import { resolveUserEmails } from '@/lib/server/user-contact';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
    try {
        const auth = await verifyAuthentication(request);
        if (!auth.authenticated || !auth.user) {
            return NextResponse.json({ 
                error: 'Unauthorized', 
                details: auth.error || 'No additional details provided by verifyAuthentication',
                userPresent: !!auth.user
            }, { status: 401 });
        }

        const hasPerm = await hasServerPermissionForUser(getDb()!, auth.user.userId, 'canViewHierarchy');
        if (!hasPerm) {
            return NextResponse.json({ error: 'Permission denied' }, { status: 403 });
        }

        const { searchParams } = new URL(request.url);
        const chapterId = searchParams.get('chapterId');

        if (!chapterId) {
            return NextResponse.json({ error: 'Chapter ID is required' }, { status: 400 });
        }

        ensureAdminInitialized();
        const db = getDb();
        if (!db) throw new Error('DB connection failed');

        // Fetch Users
        let queryRef: FirebaseFirestore.Query = db.collection('users');
        if (chapterId !== 'all') {
            queryRef = queryRef.where('chapterId', '==', chapterId);
        }
        const snapshot = await queryRef.get();
        // Departed and erased members are off the chart: their records are
        // retained, but they no longer appear in the hierarchy. Docs with
        // no memberStatus field are active (the field predates lifecycle).
        const visibleDocs = snapshot.docs.filter(d => {
            const status = d.data().memberStatus;
            return status !== 'departed' && status !== 'erased';
        });
        const userIds = visibleDocs.map(d => d.id);

        // Perf (speed pass 2026-12-01): the three legs below depend
        // only on userIds, so they run concurrently, and the 30-doc
        // 'in' chunks inside the two Firestore legs run in parallel
        // instead of one awaited query at a time (~9 + ~9 sequential
        // round trips for the full chart). Every chunk writes disjoint
        // map keys, so the resulting maps are identical to the old
        // sequential build.
        const chunksOf30 = (ids: string[]): string[][] => {
            const out: string[][] = [];
            for (let i = 0; i < ids.length; i += 30) out.push(ids.slice(i, i + 30));
            return out;
        };

        // Fetch ALL relationships for these users (many-to-many)
        const relationshipsPromise = (async () => {
            const relationshipsMap: Record<string, Array<{ managerId: string; type: 'direct' | 'dotted' }>> = {};
            await Promise.all(chunksOf30(userIds).map(async (batch) => {
                const relSnapshot = await db.collection('reporting_relationships')
                    .where('subordinateId', 'in', batch)
                    .get();

                relSnapshot.docs.forEach(doc => {
                    const data = doc.data();
                    if (!relationshipsMap[data.subordinateId]) {
                        relationshipsMap[data.subordinateId] = [];
                    }
                    relationshipsMap[data.subordinateId].push({
                        managerId: data.managerId,
                        type: data.type || 'direct'
                    });
                });
            }));
            return relationshipsMap;
        })();

        // Fetch grant expiries for these users (expiry-ui plan 5.2):
        // roles/{uid}.expiresAt (contracts 2.2) surfaced read-side as an
        // ISO string under `roleExpiresAt`, null when no expiring grant.
        const roleExpiresPromise = (async () => {
            const roleExpiresMap: Record<string, string | null> = {};
            await Promise.all(chunksOf30(userIds).map(async (batch) => {
                const rolesSnap = await db.collection('roles')
                    .where('__name__', 'in', batch)
                    .get();
                rolesSnap.docs.forEach((roleDoc: any) => {
                    const raw = roleDoc.data()?.expiresAt;
                    if (!raw) { roleExpiresMap[roleDoc.id] = null; return; }
                    if (typeof raw === 'string') { roleExpiresMap[roleDoc.id] = raw; return; }
                    if (typeof raw.toDate === 'function') {
                        try { roleExpiresMap[roleDoc.id] = raw.toDate().toISOString(); } catch { roleExpiresMap[roleDoc.id] = null; }
                        return;
                    }
                    if (raw instanceof Date) { roleExpiresMap[roleDoc.id] = raw.toISOString(); return; }
                    roleExpiresMap[roleDoc.id] = null;
                });
            }));
            return roleExpiresMap;
        })();

        // Contact doorway: email no longer lives on the user record;
        // resolve the listed users' addresses in one batch through
        // the gated contact records (Firebase Auth fallback).
        const [relationshipsMap, roleExpiresMap, emailMap] = await Promise.all([
            relationshipsPromise,
            roleExpiresPromise,
            resolveUserEmails(db, userIds).catch(() => new Map<string, string>()),
        ]);

        const users = visibleDocs.map(doc => {
            const data = doc.data();
            const userId = doc.id;

            // Get managers from new collection, fallback to legacy managerId
            let managerIds = relationshipsMap[userId] || [];

            // If no relationships found but legacy managerId exists, use that
            if (managerIds.length === 0 && data.managerId) {
                managerIds = [{ managerId: data.managerId, type: 'direct' as const }];
            }

            return {
                id: userId,
                displayName: data.displayName || 'Unknown',
                email: emailMap.get(userId) ?? null,
                photoURL: data.photoURL || null,
                role: data.displayRole || data.role || 'member',
                roleExpiresAt: roleExpiresMap[userId] ?? null,
                chapterId: data.chapterId,
                // NEW: Array of managers instead of single managerId
                managerIds,
                // LEGACY: Keep for backward compatibility
                managerId: managerIds.length > 0 ? managerIds[0].managerId : null,
            };
        });

        return NextResponse.json({ users });

    } catch (error) {
        console.error('[Hierarchy Users API] Error:', error);
        return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
    }
}
