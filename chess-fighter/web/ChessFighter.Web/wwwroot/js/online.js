// Friends-only online games over Firebase (Firestore + anonymous sign-in). The Firebase SDK is loaded on demand, only when the
// player opens the online screen, so everyone else pays nothing for it. A game is a document plus a list of "move" documents:
// the seed and the actions are all either phone needs to rebuild the game with the same engine.
window.pconline = (function () {
    const V = '10.14.1';
    const BASE = 'https://www.gstatic.com/firebasejs/' + V + '/';
    const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const RULES = 1;               // bump when a change to the game rules would make old games replay differently
    let fb = null, uid = null, unsubs = [];

    const cfg = () => (window.FIGHTER_FIREBASE && window.FIGHTER_FIREBASE.projectId) ? window.FIGHTER_FIREBASE : null;

    async function load() {
        if (fb) return fb;
        const [a, au, fs] = await Promise.all([
            import(BASE + 'firebase-app.js'), import(BASE + 'firebase-auth.js'), import(BASE + 'firebase-firestore.js')]);
        const app = a.initializeApp(cfg());
        fb = { a, au, fs, app, auth: au.getAuth(app), db: fs.getFirestore(app) };
        return fb;
    }

    async function signIn() {
        const f = await load();
        if (!f.auth.currentUser) {
            await new Promise(res => { const un = f.au.onAuthStateChanged(f.auth, () => { un(); res(); }); });
        }
        if (!f.auth.currentUser) await f.au.signInAnonymously(f.auth);
        uid = f.auth.currentUser.uid;
        return uid;
    }

    const pad = n => String(n);   // the move's document id is its position in the game
    const err = e => (e && (e.code || e.message)) ? String(e.code || e.message) : 'error';

    function info(snap) {
        const d = snap.data();
        return {
            code: snap.id, host: d.host, guest: d.guest || '', hostWhite: !!d.hostWhite, seed: String(d.seed),
            status: d.status, moves: d.moves || 0, lastBy: d.lastBy || '', resigned: d.resigned || '', rules: d.rules || 0,
            created: d.created && d.created.toMillis ? d.created.toMillis() : 0,
            updated: d.updated && d.updated.toMillis ? d.updated.toMillis() : 0,
        };
    }

    function randomSeed() {
        // 52 bits, so the number is exact in JavaScript and in C#
        const hi = Math.floor(Math.random() * 0x100000), lo = Math.floor(Math.random() * 0x100000000);
        return String(hi * 0x100000000 + lo);
    }

    return {
        available: () => !!cfg(),

        /** Sign in (anonymously, the first time) and return this phone's player id. */
        start: async () => { try { return { ok: true, uid: await signIn() }; } catch (e) { return { ok: false, error: err(e) }; } },

        /** Start a game: returns its 6-letter code. */
        create: async () => {
            try {
                const f = await load(); await signIn();
                const { doc, getDoc, setDoc, serverTimestamp } = f.fs;
                for (let tries = 0; tries < 5; tries++) {
                    let code = ''; for (let i = 0; i < 6; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
                    const ref = doc(f.db, 'games', code);
                    if ((await getDoc(ref)).exists()) continue;
                    await setDoc(ref, {
                        host: uid, guest: '', players: [uid], seed: randomSeed(), hostWhite: Math.random() < 0.5, rules: RULES,
                        status: 'waiting', moves: 0, lastBy: '', resigned: '', created: serverTimestamp(), updated: serverTimestamp(),
                    });
                    return { ok: true, code };
                }
                return { ok: false, error: 'busy' };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        /** Join (or reopen) a game by its code. */
        join: async (codeIn) => {
            try {
                const f = await load(); await signIn();
                const { doc, getDoc, updateDoc, serverTimestamp } = f.fs;
                const code = String(codeIn || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
                if (code.length !== 6) return { ok: false, error: 'badcode' };
                const ref = doc(f.db, 'games', code);
                let snap = await getDoc(ref);
                if (!snap.exists()) return { ok: false, error: 'notfound' };
                let g = info(snap);
                if (g.rules !== RULES) return { ok: false, error: 'version' };
                if (g.host !== uid && g.guest !== uid) {
                    if (g.guest) return { ok: false, error: 'full' };
                    await updateDoc(ref, { guest: uid, players: [g.host, uid], status: 'active', updated: serverTimestamp() });
                    snap = await getDoc(ref); g = info(snap);
                }
                return { ok: true, game: g };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        /** All of this player's games, newest first. */
        list: async () => {
            try {
                const f = await load(); await signIn();
                const { collection, query, where, getDocs } = f.fs;
                const snap = await getDocs(query(collection(f.db, 'games'), where('players', 'array-contains', uid)));
                const games = snap.docs.map(info).sort((a, b) => b.updated - a.updated);
                return { ok: true, games };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        /** Live updates for one game: the game document and its list of moves. Both go straight to the .NET object. */
        watch: async (code, ref) => {
            try {
                const f = await load(); await signIn();
                const { doc, collection, query, orderBy, onSnapshot } = f.fs;
                unsubs.forEach(u => u()); unsubs = [];
                unsubs.push(onSnapshot(doc(f.db, 'games', code), s => { if (s.exists()) ref.invokeMethodAsync('OnGame', JSON.stringify(info(s))).catch(() => { }); }));
                unsubs.push(onSnapshot(query(collection(f.db, 'games', code, 'moves'), orderBy('idx')), s => {
                    const list = s.docs.map(d => { const m = d.data(); return { idx: m.idx, k: m.k, f: m.f, t: m.t, a: m.a, by: m.by }; });
                    ref.invokeMethodAsync('OnMoves', JSON.stringify(list)).catch(() => { });
                }));
                return { ok: true };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        unwatch: () => { unsubs.forEach(u => u()); unsubs = []; },

        /** Send one action; its position in the game is fixed by the document id, so a move can never be written twice. */
        sendMove: async (code, idx, k, from, to, aux) => {
            try {
                const f = await load(); await signIn();
                const { doc, writeBatch, serverTimestamp } = f.fs;
                const b = writeBatch(f.db);
                b.set(doc(f.db, 'games', code, 'moves', pad(idx)), { idx, k, f: from, t: to, a: aux, by: uid, at: serverTimestamp() });
                b.update(doc(f.db, 'games', code), { moves: idx + 1, lastBy: uid, updated: serverTimestamp() });
                await b.commit();
                return { ok: true };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        resign: async (code) => {
            try {
                const f = await load(); await signIn();
                await f.fs.updateDoc(f.fs.doc(f.db, 'games', code), { status: 'over', resigned: uid, updated: f.fs.serverTimestamp() });
                return { ok: true };
            } catch (e) { return { ok: false, error: err(e) }; }
        },

        markOver: async (code) => {
            try {
                const f = await load(); await signIn();
                await f.fs.updateDoc(f.fs.doc(f.db, 'games', code), { status: 'over', updated: f.fs.serverTimestamp() });
                return { ok: true };
            } catch (e) { return { ok: false, error: err(e) }; }
        },
    };
})();
