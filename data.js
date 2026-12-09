// DigJim NFC – datalaget for websidene (oversikten /dashboard/, kundesiden /id/ og admin /admin/)      version 261209g
//
// ALLE kald til databasen samles her. Siderne kender kun funktionerne i `datalag` og de almindelige
// objekter de returnerer – ikke database, tabeller eller kolonnenavne. Ved skift af database
// (fx Azure) skal kun denne fil skrives om.
//
// Fejl: alle fejl kastes som DataFeil med norsk tekst (e.melding / e.message).
//   e.avvist = true: en forretningsregel afviste handlingen (fx "Ordren må være ferdig plukket").
//
// "Sikkerhed:" ved hver funktion beskriver hvad databasen håndhæver i dag (RLS = rækkeadgang pr.
// bruger, regler i databasefunktioner). Det SKAL genskabes i et nyt API-lag, hvis databasen skiftes.
// Fælles RLS: en indlogget bruger ser og ændrer kun egne rækker (ejer = brugerens id).
// Anonyme (kundesiden) har ingen tabeladgang – kun slaaOppEnhet og registrerGarantiSomKunde.
//
// Kun publishable key her – ALDRI secret key.
(function () {
  "use strict";
  const BASIS = "https://yctucjpdhpxyhsdxrxow.supabase.co";
  const NOEGLE = "sb_publishable_qTQTBe4enPihWMrL8PnaUA_ZtiRAyvM";
  const SESSION_NAVN = "nfc_ov3";

  class DataFeil extends Error {
    constructor(melding, avvist) { super(melding); this.name = "DataFeil"; this.melding = melding; this.avvist = !!avvist; }
  }

  let session = null;
  // Fælles login mellem faner (261209g): Sporing og DemoERP kan dele login (DemoERP-fanen får en kopi).
  // Supabase-fornyelsestokens kan kun bruges én gang, så når én fane fornyer, sendes det nye login til
  // de andre faner (BroadcastChannel), og kun én fane fornyer ad gangen (navigator.locks).
  // Login gemmes fortsat kun pr. fane (sessionStorage) og forsvinder, når browseren lukkes.
  let kanal = null;
  try { kanal = new BroadcastChannel("nfc_session"); } catch (_) {}
  function gemLokalt(s) {
    session = s;
    try { s ? sessionStorage.setItem(SESSION_NAVN, JSON.stringify(s)) : sessionStorage.removeItem(SESSION_NAVN); } catch (_) {}
  }
  function gemSession(s, del = true) {
    gemLokalt(s);
    if (del && kanal) try { kanal.postMessage({ type: s ? "session" : "logout", s }); } catch (_) {}
  }
  if (kanal) kanal.onmessage = (e) => {
    const m = e.data || {};
    // Kun faner, der allerede er logget ind som samme bruger, tager imod et fornyet login.
    if (m.type === "session" && m.s && session && session.email === m.s.email && m.s.udloeber > session.udloeber) gemLokalt(m.s);
  };
  async function medLaas(fn) {
    if (navigator.locks && navigator.locks.request) return navigator.locks.request("nfc_session_fornyelse", fn);
    return fn();
  }

  async function auth(type, body) {
    let r;
    try {
      r = await fetch(`${BASIS}/auth/v1/token?grant_type=${type}`, { method:"POST",
        headers:{ apikey:NOEGLE, "Content-Type":"application/json" }, body:JSON.stringify(body) });
    } catch (_) { throw new DataFeil("Ingen forbindelse til serveren – sjekk nettet"); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const m = d.error_description || d.msg || d.message || "HTTP " + r.status;
      throw new DataFeil(/invalid login/i.test(m) ? "Feil e-post eller passord" : m);
    }
    return { access_token:d.access_token, refresh_token:d.refresh_token,
             udloeber:Date.now() + (d.expires_in || 3600) * 1000, email:d.user && d.user.email };
  }

  async function sikrToken() {
    if (!session) throw new DataFeil("Ikke innlogget");
    if (Date.now() <= session.udloeber - 60000) return;
    await medLaas(async () => {
      await new Promise((r) => setTimeout(r, 60));            // lad et evt. nyt login fra en anden fane nå frem
      if (!session) throw new DataFeil("Ikke innlogget");
      if (Date.now() <= session.udloeber - 60000) return;   // en anden fane har netop fornyet
      try {
        const ny = await auth("refresh_token", { refresh_token:session.refresh_token });
        ny.email = ny.email || session.email; gemSession(ny);
      } catch (e) {
        await new Promise((r) => setTimeout(r, 400));          // nåede en anden fanes fornyelse frem imens?
        if (session && Date.now() <= session.udloeber - 60000) return;
        gemLokalt(null);
        throw new DataFeil("Innloggingen er utløpt – logg inn på nytt (Logg ut → logg inn)");
      }
    });
  }

  // anonym = true: kundesiden (ingen login)
  async function rest(metode, sti, body, ekstra, anonym) {
    if (!anonym) await sikrToken();
    let r;
    try {
      r = await fetch(`${BASIS}/rest/v1/${sti}`, { method:metode,
        headers:Object.assign({ apikey:NOEGLE, "Content-Type":"application/json" },
                              anonym ? {} : { Authorization:"Bearer " + session.access_token }, ekstra || {}),
        body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (_) { throw new DataFeil("Ingen forbindelse til serveren – sjekk nettet"); }
    const tekst = await r.text();
    let d = null; try { d = tekst ? JSON.parse(tekst) : null; } catch (_) { d = null; }
    if (r.status === 401 && !anonym) throw new DataFeil("Innloggingen er utløpt – logg inn på nytt");
    if (!r.ok) throw new DataFeil((d && (d.message || d.hint)) || "HTTP " + r.status);
    return d;
  }
  const hent = (tabel, q) => rest("GET", `${tabel}?${new URLSearchParams(q)}`);
  const rpc = (navn, args, anonym) => rest("POST", `rpc/${navn}`, args, undefined, anonym);
  // Svar fra databasefunktion: {ok:false, fejl} -> DataFeil(avvist)
  function svar(d) { if (d && d.ok === false) throw new DataFeil(d.fejl || "Avvist", true); return d; }

  // Admin-kald: "Ingen tilgang" fra databasen -> norsk tekst
  async function adminRpc(navn, args) {
    try { return await rpc(navn, args); }
    catch (e) { throw /ingen tilgang|permission denied/i.test(e.message) ? new DataFeil("Ingen tilgang – kun for administrator") : e; }
  }
  async function logg(uid, type, tekst) {
    const t = tekst == null ? "" : String(tekst).trim();
    await rpc("d3_log", { p_uid:uid, p_type:type, p_tekst:t || null, p_kilde:"app" });
  }
  // Brugerens id fra adgangsbilletten (JWT "sub")
  function brugerId() {
    try { return JSON.parse(atob(session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub || ""; } catch (_) { return ""; }
  }

  // ---------- fra databasens rækker til almindelige objekter ----------
  const en = (x) => Array.isArray(x) ? (x[0] || null) : (x || null);
  const produkt = (p) => p ? { id:p.id, varenr:p.varenr, navn:p.navn, kategori:p.kategori ?? null,
    pris:p.pris == null ? null : Number(p.pris), aktiv:p.aktiv !== false, opprettet:p.oprettet ?? null, oppdatert:p.opdateret ?? null } : null;
  const enhet = (e) => { const r = en(e.d3_registreringer); return {
    uid:e.uid, status:e.status, batch:e.batch ?? null, produsert:e.produceret ?? null, endret:e.rettet ?? null,
    detaljer:e.detaljer ?? null, produktId:e.produkt_id ?? null, produksjonsordreId:e.prodordre_id ?? null,
    kundeordreId:e.kundeordre_id ?? null, forsendelseId:e.forsendelse_id ?? null, produkt:produkt(e.d3_produkter),
    registrering: r ? { kundeNavn:r.kunde_navn, garantiSlutt:r.garanti_slut ?? null } : null }; };
  const prodordre = (o) => ({ id:o.id, ordrenr:o.ordrenr, produktId:o.produkt_id, produkt:produkt(o.d3_produkter),
    antall:o.antal, batch:o.batch ?? null, leveringsdato:o.leveringsdato ?? null, status:o.status,
    ferdig:o.faerdig ?? null, eksportert:o.eksporteret ?? null });
  const kundeordre = (o) => ({ id:o.id, ordrenr:o.ordrenr, kundenr:o.kundenr ?? null, kundenavn:o.kundenavn ?? null,
    leveringsdato:o.leveringsdato ?? null, status:o.status,
    linjer:(o.d3_ordrelinjer || []).map((l) => ({ produktId:l.produkt_id, antall:l.antal, produkt:produkt(l.d3_produkter) })) });
  const forsendelse = (f) => { const k = f.d3_kundeordrer || {}; return { id:f.id, kundeordreId:f.kundeordre_id,
    ordrenr:k.ordrenr ?? null, kundenr:k.kundenr ?? null, kundenavn:k.kundenavn ?? null,
    sendt:f.sendt ?? null, fraktnr:f.fragtnr ?? null, eksportert:f.eksporteret ?? null }; };
  const registrering = (r) => ({ uid:r.uid, kundeNavn:r.kunde_navn, epost:r.email ?? null, plassering:r.placering ?? null,
    garantiStart:r.garanti_start ?? null, garantiSlutt:r.garanti_slut ?? null, opprettet:r.oprettet ?? null });
  const hendelse = (h) => ({ id:h.id, uid:h.uid ?? null, type:h.type, tekst:h.tekst ?? null, kilde:h.kilde, tid:h.tid });
  const importrapport = (r) => ({ nye:r.nye || 0, oppdatert:r.opdateret || 0, uendret:r.uaendret || 0,
    hoppetOver:r.sprunget || 0, linjer:r.linjer || 0, lagret:!!r.gemt,
    feil:(r.fejl || []).map((f) => ({ linje:f.linje, tekst:f.fejl })) });
  const IMPORT = { produkter:"d3_import_produkter", produksjonsordrer:"d3_import_prodordrer", kundeordrer:"d3_import_kundeordrer" };
  const iDag = () => new Date().toISOString();

  window.DataFeil = DataFeil;
  window.datalag = {
    // ===== Innlogging (oversikten) =====
    /** Sikkerhed: kun brugere oprettet af administrator (selvregistrering slået fra). */
    async loggInn(epost, passord) { gemSession(await auth("password", { email:epost.trim(), password:passord })); },
    loggUt() { gemSession(null, false); },
    erInnlogget() { return !!session; },
    innloggetEpost() { return session ? (session.email || "") : ""; },
    /** Henter en tidligere innlogging i samme browserfane. Returnerer true hvis innlogget. */
    gjenopprettInnlogging() {
      try { const s = JSON.parse(sessionStorage.getItem(SESSION_NAVN) || "null"); if (s && s.refresh_token) session = s; } catch (_) {}
      return !!session;
    },

    // ===== Læsning (oversikten) =====
    /** Alle enheder med produkt og evt. garantiregistrering, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentEnheter() {
      const r = await hent("d3_enheder", { select:"uid,status,batch,produceret,rettet,detaljer,produkt_id,prodordre_id,kundeordre_id,forsendelse_id,"
        + "d3_produkter!produkt_id(id,varenr,navn,kategori,pris,aktiv),d3_registreringer(kunde_navn,garanti_slut)", order:"produceret.desc" });
      return r.map(enhet);
    },
    /** Alle produkter (også inaktive), varenr stigende. Sikkerhed: RLS – kun egne. */
    async hentProdukter() { return (await hent("d3_produkter", { select:"*", order:"varenr" })).map(produkt); },
    /** Alle produktionsordrer, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentProduksjonsordrer() {
      return (await hent("d3_prodordrer", { select:"*,d3_produkter!produkt_id(id,varenr,navn,kategori,pris,aktiv)", order:"id.desc" })).map(prodordre);
    },
    /** Alle kundeordrer med linjer, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentKundeordrer() {
      return (await hent("d3_kundeordrer", { select:"*,d3_ordrelinjer(antal,produkt_id,d3_produkter!produkt_id(id,varenr,navn,kategori,pris,aktiv))", order:"id.desc" })).map(kundeordre);
    },
    /** Alle forsendelser med kundeordre, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentForsendelser() {
      return (await hent("d3_forsendelser", { select:"*,d3_kundeordrer!kundeordre_id(ordrenr,kundenr,kundenavn)", order:"id.desc" })).map(forsendelse);
    },
    /** Seneste hændelser for alle enheder, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentSisteHendelser(antall = 300) {
      return (await hent("d3_haendelser", { select:"*", order:"tid.desc", limit:String(antall) })).map(hendelse);
    },
    /** Hændelser for én enhed, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentHendelser(uid) {
      return (await hent("d3_haendelser", { select:"*", uid:"eq." + uid, order:"tid.desc" })).map(hendelse);
    },
    /** Importloggen, nyeste først. Sikkerhed: RLS – kun egne. */
    async hentImportlogg(antall = 100) {
      return (await hent("d3_importlog", { select:"*", order:"id.desc", limit:String(antall) }))
        .map((i) => ({ tid:i.tid, filtype:i.filtype, filnavn:i.filnavn ?? null, nye:i.nye, oppdatert:i.opdateret, hoppetOver:i.sprunget, feil:i.fejl }));
    },

    // ===== Admin (kun admin-siden /admin/) =====
    // Sikkerhed for HELE afsnittet: databasefunktionerne (security definer) kontrollerer selv at den
    // indloggede står på admin-listen (tabel d3_admin) og afviser alle andre med "Ingen tilgang".
    // Siden selv viser kun – den giver ingen adgang. Ingen passwords eller nøgler håndteres her.

    /** Er den indloggede administrator? Sikkerhed: databasefunktion d3_er_admin (admin-listen). */
    async erAdmin() {
      try { return (await rpc("d3_er_admin", {})) === true; } catch (_) { return false; }
    },
    /** Én linje pr. bruger: login, aktivitet og antal. Test-brikker (7E:57…) tælles ikke.
     *  Sikkerhed: d3_brugerstatistik – kun admin. Kun tal, datoer og e-mail. */
    async hentBrugerstatistikk() {
      const r = await adminRpc("d3_brugerstatistik", {});
      return (r || []).map((x) => ({ epost:x.epost, opprettet:x.oprettet, sistInnlogget:x.sidst_login,
        sisteAktivitet:x.sidste_aktivitet, enheter:x.enheder, produksjonsordrer:x.prodordrer, kundeordrer:x.kundeordrer,
        hendelser7:x.haendelser_7, hendelser30:x.haendelser_30, kundeside30:x.kundeside_30 }));
    },
    /** Aktivitet for én bruger pr. dag og type de sidste `dager` dage (1–92).
     *  Returnerer [{dato:"ÅÅÅÅ-MM-DD", type, kilde, antall}]. Kilde "web" = anonym kunde på kundesiden.
     *  Sikkerhed: d3_brukeraktivitet – kun admin. Aktivitetsloggen overlever nulstilling, gemmes 3 måneder. */
    async hentBrukeraktivitet(epost, dager = 30) {
      const r = await adminRpc("d3_brukeraktivitet", { p_epost:epost, p_dager:dager });
      return (r || []).map((x) => ({ dato:x.dato, type:x.type, kilde:x.kilde, antall:Number(x.antall) || 0 }));
    },
    /** Nulstiller én brugers data til startdata (4 produkter, 3 prod.ordrer, 2 kundeordrer).
     *  Aktivitetsloggen bevares. Sikkerhed: d3_nullstill_bruker – kun admin; logges i admin-loggen. */
    async nullstillBruker(epost) { svar(await adminRpc("d3_nullstill_bruker", { p_epost:epost })); },
    /** Alle data for én bruger som ét objekt (til fil). Sikkerhed: d3_admin_eksport – kun admin; logges. */
    async eksporterBruker(epost) {
      const d = svar(await adminRpc("d3_admin_eksport", { p_epost:epost }));
      adminRpc("d3_admin_eksport_logg", { p_epost:epost }).catch(() => {});
      return d;
    },
    /** Finder en brik på tværs af alle brugere: ejer, status, produkt, ordrer, registrering, hændelser.
     *  Returnerer {funnet:false} hvis ukendt. Sikkerhed: d3_finn_brikke – kun admin. */
    async finnBrikke(id) {
      const d = await adminRpc("d3_finn_brikke", { p_id:id });
      if (d && d.fejl) throw new DataFeil(d.fejl, true);
      return d;
    },
    /** Brikker med mange web-skanninger (kundesiden) – mulige kopier. Sikkerhed: d3_mistenkelige – kun admin. */
    async hentMistenkelige(dager = 30, minimum = 10) {
      const r = await adminRpc("d3_mistenkelige", { p_dager:dager, p_min:minimum });
      return (r || []).map((x) => ({ uid:x.uid, eier:x.eier, skanninger:Number(x.skanninger), dager:Number(x.dager_med_skanning),
        forste:x.forste, siste:x.siste }));
    },
    /** Tal for hele systemet. Sikkerhed: d3_systemstatus – kun admin. */
    async hentSystemstatus() { return adminRpc("d3_systemstatus", {}); },
    /** Admin-loggen, nyeste først. Sikkerhed: d3_hent_adminlogg – kun admin. */
    async hentAdminlogg(antall = 200) { return (await adminRpc("d3_hent_adminlogg", { p_antall:antall })) || []; },
    /** Logger en admin-handling (nfc_toemt, nfc_oppdatert, nfc_laast, selvtest, innlogget). Fejl ignoreres.
     *  Sikkerhed: d3_admin_logg – kun admin, kun kendte handlinger. */
    loggAdminhandling(handling, detaljer) {
      if (!session) return;
      rpc("d3_admin_logg", { p_handling:handling, p_detaljer:detaljer == null ? null : String(detaljer) }).catch(() => {});
    },

    // ===== Flow-funktioner (som appen) – bruges af selvtesten på admin-siden =====
    // Sikkerhed: samme som appen – RLS (kun egne rækker) og reglerne i databasefunktionerne.
    /** Én enhed med produkt og registrering, eller null. */
    async hentEnhet(uid) {
      return en((await hent("d3_enheder", { select:"uid,status,batch,produceret,rettet,detaljer,produkt_id,prodordre_id,kundeordre_id,forsendelse_id,"
        + "d3_produkter!produkt_id(id,varenr,navn,kategori,pris,aktiv),d3_registreringer(kunde_navn,garanti_slut)", uid:"eq." + uid })).map(enhet));
    },
    /** Garantiregistreringen for én enhed, eller null. */
    async hentRegistrering(uid) { return en((await hent("d3_registreringer", { select:"*", uid:"eq." + uid })).map(registrering)); },
    /** Alle egne garantiregistreringer. */
    async hentRegistreringer() { return (await hent("d3_registreringer", { select:"*" })).map(registrering); },
    /** Antal rækker med en anden ejer, som brugeren kan se (skal være 0). */
    async antallFremmedeRader() {
      const mig = brugerId(); let n = 0;
      for (const t of ["d3_produkter", "d3_kundeordrer", "d3_haendelser"]) n += (await hent(t, { select:"ejer", ejer:"neq." + mig })).length;
      return n;
    },
    /** Producerer en enhed på en produktionsordre. Returnerer {uid, ny, produsert, antall, ferdig}. */
    async produserEnhet(uid, produksjonsordreId, brikkeinfo) {
      const s = svar(await rpc("d3_producer", { p_uid:uid, p_prodordre:produksjonsordreId, p_detaljer:brikkeinfo ?? null }));
      return { uid:s.uid, ny:!!s.ny, produsert:Number(s.produceret), antall:Number(s.antal), ferdig:!!s.faerdig };
    },
    /** Lægger en enhed på lager. Returnerer {uid, alleredePaaLager}. */
    async leggPaaLager(uid) { const s = svar(await rpc("d3_paa_lager", { p_uid:uid })); return { uid:s.uid, alleredePaaLager:!!s.allerede }; },
    /** Plukker en enhed til en kundeordre. Returnerer {mangler, ferdig}. */
    async plukkEnhet(kundeordreId, uid) {
      const s = svar(await rpc("d3_pluk", { p_kundeordre:kundeordreId, p_uid:uid })); return { mangler:Number(s.mangler), ferdig:!!s.faerdig };
    },
    /** Fortryder pluk – enheden tilbage på lager. */
    async angrePlukk(uid) { svar(await rpc("d3_fortryd_pluk", { p_uid:uid })); },
    /** Skifter en registreret enhed ud med en ny. Returnerer {gammel, ny, kunde}. */
    async skiftUtEnhet(gammelUid, nyUid) {
      const s = svar(await rpc("d3_udskift", { p_gammel:gammelUid, p_ny:nyUid })); return { gammel:s.gammel, ny:s.ny, kunde:s.kunde ?? null };
    },
    /** Kasserer en enhed og logger årsagen. */
    async kasserEnhet(uid, aarsag) {
      await rest("PATCH", `d3_enheder?uid=eq.${encodeURIComponent(uid)}`, { status:"kasseret", rettet:iDag() }, { Prefer:"return=minimal" });
      await logg(uid, "kasseret", aarsag);
    },
    async lagreNotat(uid, tekst) { await logg(uid, "note", tekst); },
    async registrerBestilling(uid, tekst) { await logg(uid, "bestilt", tekst); },
    /** Nulstiller den indloggedes egne data til startdata. Sikkerhed: d3_nulstil – kun egne rækker. */
    // ===== DemoERP (/erp/, d3_21) – kun under evaluering. Sikkerhed: databasefunktionerne afviser ved live. =====
    /** Kundekartotek + kunder der kun findes på ordrer (fra_ordre = true). */
    async erpKunder() { return svar(await rpc("d3_erp_kunder", {})).kunder || []; },
    async erpLagreKunde(k) { svar(await rpc("d3_erp_lagre_kunde", { p_kundenr:k.kundenr, p_navn:k.navn, p_adresse:k.adresse || null,
      p_postnr:k.postnr || null, p_sted:k.sted || null, p_epost:k.epost || null, p_telefon:k.telefon || null })); },
    async erpSlettKunde(kundenr) { svar(await rpc("d3_erp_slett_kunde", { p_kundenr:kundenr })); },
    /** Lager pr. vare: produsert, paa_lager, plukket, solgt, i_produksjon, bestilt, i_bruk. */
    async erpLager() { return svar(await rpc("d3_erp_lager", {})).lager || []; },
    /** Sletter vare / prodordre / kundeordre der ikke er brugt endnu. */
    async erpSlett(type, nr) { svar(await rpc("d3_erp_slett", { p_type:type, p_nr:nr })); },
    async erpFakturerbare() { return svar(await rpc("d3_erp_fakturerbare", {})).forsendelser || []; },
    async erpLagFaktura(forsendelseId) { return svar(await rpc("d3_erp_lag_faktura", { p_forsendelse_id:forsendelseId })).fakturanr; },
    /** DemoERP: registrerer en udgående melding (kunde, vare, prodordre, kundeordre, slettet) til fanen Meldinger. Fejl ignoreres. */
    async erpUtboks(type, tekst, linjer) { try { svar(await rpc("d3_erp_utboks", { p_type:type, p_tekst:tekst, p_linjer:linjer })); } catch (_) {} },
    async erpFakturaer() { return svar(await rpc("d3_erp_fakturaer", {})).fakturaer || []; },

    /** Evalueringsflag (d3_20): true = evalueringsversjon med begrensninger. Ingen login nødvendig. true ved fejl. */
    async evaluering() { try { return (await rpc("d3_evaluering", {}, true)) !== false; } catch (_) { return true; } },
    /** Demo-ERP (d3_18): gemmer en eksporteret CSV som "modtaget i ERP". linjer = [[kolonner], [værdier] ...] */
    async erpMotta(type, filnavn, linjer) { svar(await rpc("d3_erp_motta", { p_type:type, p_filnavn:filnavn, p_linjer:linjer })); },
    /** Demo-ERP: brugerens modtagne filer, nyeste først: [{id, tid, type, filnavn, antall, linjer}] */
    async hentErpInnboks() { return (await rpc("d3_hent_erp_innboks", {})) || []; },
    async nullstillDemo(kilde = "pc") { svar(await rpc("d3_nulstil", { p_kilde:kilde })); },
    /** Må den indloggede selv nulstille? (admin-indstilling, d3_17). false ved fejl. */
    async demoNullstillTillatt() { try { return (await rpc("d3_demo_nullstill_tillatt", {})) === true; } catch (_) { return false; } },
    /** Admin: slå "brugerne kan nulstille selv" til/fra. Sikkerhed: kun admin (d3_sett_demo_nullstill). */
    async settDemoNullstill(tillatt) { svar(await adminRpc("d3_sett_demo_nullstill", { p_tillatt:!!tillatt })); },
    /** Kan en anonym bruger læse tabellerne direkte? (skal være false) */
    async anonymKanLeseTabeller() {
      try { await rest("GET", "d3_enheder?select=uid&limit=1", undefined, undefined, true); return true; } catch (_) { return false; }
    },

    /** Logger åbning/eksport i aktivitetsloggen (til statistikken). Fejl ignoreres – må aldrig
     *  forstyrre brugeren. Typer: dashboard_aapnet, eksport_ferdigmelding, eksport_forsendelser,
     *  eksport_faktura, foelgeseddel. Sikkerhed: databasefunktion d3_logg_aktivitet – kun indloggede,
     *  kun kendte typer, dubletter inden for få sekunder tælles ikke. Gemmer kun bruger, tid, type, kilde. */
    loggAktivitet(type) {
      if (!session) return;
      rpc("d3_logg_aktivitet", { p_type:type }).catch(() => {});
    },

    // ===== Sending og ERP (oversikten) =====
    /** Sender en færdigplukket kundeordre. Returnerer {forsendelseId, antallEnheter}.
     *  Sikkerhed: RLS. Databasefunktion d3_send: kun ordrer med status plukket; logger hændelser. */
    async sendOrdre(kundeordreId, fraktnr) {
      const d = svar(await rpc("d3_send", { p_kundeordre:kundeordreId, p_fragtnr:fraktnr }));
      return { forsendelseId:d.forsendelse, antallEnheter:d.enheder };
    },
    /** Import fra ERP. type: "produkter" | "produksjonsordrer" | "kundeordrer".
     *  rader: objekter med felterne varenr, navn, kategori, pris, aktiv / ordrenr, varenr, antall, batch,
     *  leveringsdato / ordrenr, kundenr, kundenavn, varenr, antall, leveringsdato. prove = true: intet gemmes.
     *  Sikkerhed: RLS. Databasefunktionerne d3_import_*: kontrol pr. linje, kendte ordrenumre springes over, importlog. */
    async importer(type, rader, prove, filnavn) {
      if (!IMPORT[type]) throw new DataFeil("Ukjent importtype: " + type);
      const ud = rader.map((r) => { const o = {}; for (const k in r) o[k === "antall" ? "antal" : k] = r[k]; return o; });
      return importrapport(await rpc(IMPORT[type], { p_rader:ud, p_test:!!prove, p_filnavn:filnavn || null }));
    },
    /** Markerer ferdigmelding for produktionsordrer som eksporteret. Sikkerhed: RLS – kun egne ordrer. */
    async merkFerdigmeldingEksportert(ider) {
      if (!ider.length) return;
      await rest("PATCH", `d3_prodordrer?id=in.(${ider.map(Number).join(",")})`, { eksporteret:iDag() }, { Prefer:"return=minimal" });
    },
    /** Markerer forsendelser (fakturagrunnlag) som eksporteret. Sikkerhed: RLS – kun egne forsendelser. */
    async merkForsendelserEksportert(ider) {
      if (!ider.length) return;
      await rest("PATCH", `d3_forsendelser?id=in.(${ider.map(Number).join(",")})`, { eksporteret:iDag() }, { Prefer:"return=minimal" });
    },

    // ===== Kundesiden (anonym – ingen login) =====
    /** Slår en enhed op som kunden. Sikkerhed: kun via databasefunktion d3_opslag (security definer):
     *  udvalgte felter, kundens navn forkortet, højst én logget web-skanning pr. minut. */
    async slaaOppEnhet(uid, nettleser) {
      const d = await rpc("d3_opslag", { p_id:uid, p_browser:nettleser }, true);
      if (d.fejl) throw new DataFeil(d.fejl, true);
      return { funnet:!!d.fundet, uid:d.uid || uid, status:d.status ?? null, varenr:d.varenr ?? null, produkt:d.produkt ?? null,
        kategori:d.kategori ?? null, batch:d.batch ?? null, produsert:d.produceret ?? null, sendt:d.sendt ?? null,
        solgt:!!d.solgt, registrert:!!d.registreret, garantiAktiv:!!d.garanti_aktiv, kunde:d.kunde ?? null,
        plassering:d.placering ?? null, garantiStart:d.garanti_start ?? null, garantiSlutt:d.garanti_slut ?? null,
        webSkanninger:d.web_scanninger ?? 0 };
    },
    /** Kunden registrerer garanti (12 måneder). Returnerer {uid, garantiSlutt}.
     *  Sikkerhed: kun via databasefunktion d3_registrer (security definer): kun sendt/leveret,
     *  navn påkrævet, gyldig e-post, højst 30 registreringer i timen i alt. */
    async registrerGarantiSomKunde(uid, navn, epost, plassering) {
      const d = svar(await rpc("d3_registrer", { p_id:uid, p_navn:navn, p_email:epost || null, p_placering:plassering || null }, true));
      return { uid:d.uid, garantiSlutt:d.garanti_slut ?? null };
    },
  };
})();
