// DigJim NFC – datalaget for websidene (oversikten /dashboard/ og kundesiden /id/)      version 261130d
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
  function gemSession(s) {
    session = s;
    try { s ? sessionStorage.setItem(SESSION_NAVN, JSON.stringify(s)) : sessionStorage.removeItem(SESSION_NAVN); } catch (_) {}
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
    if (Date.now() > session.udloeber - 60000) {
      const ny = await auth("refresh_token", { refresh_token:session.refresh_token });
      ny.email = ny.email || session.email; gemSession(ny);
    }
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
    loggUt() { gemSession(null); },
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

    // ===== Brugerstatistik (kun Leif) =====
    /** Må den indloggede se brugerstatistikken? (Kun visning – databasen kontrollerer selv.) */
    kanSeStatistikk() { return this.innloggetEpost().toLowerCase() === "leif.ibsen@gmail.com"; },
    /** Én linje pr. bruger: login, aktivitet og antal. Test-brikker (7E:57…) tælles ikke.
     *  Sikkerhed: databasefunktion d3_brugerstatistik (security definer) – læser på tværs af brugere,
     *  men afviser alle andre end leif.ibsen@gmail.com. Kun tal, datoer og e-mail. */
    async hentBrugerstatistikk() {
      let r;
      try { r = await rpc("d3_brugerstatistik", {}); }
      catch (e) { throw /ingen tilgang|permission denied/i.test(e.message) ? new DataFeil("Ingen tilgang til brukerstatistikk") : e; }
      return (r || []).map((x) => ({ epost:x.epost, opprettet:x.oprettet, sistInnlogget:x.sidst_login,
        sisteAktivitet:x.sidste_aktivitet, enheter:x.enheder, produksjonsordrer:x.prodordrer, kundeordrer:x.kundeordrer,
        hendelser7:x.haendelser_7, hendelser30:x.haendelser_30, kundeside30:x.kundeside_30 }));
    },

    /** Aktivitet for én bruger pr. dag og type de sidste `dager` dage (1–92). Returnerer
     *  [{dato:"ÅÅÅÅ-MM-DD", type, kilde, antall}]. Kilde "web" = anonym kunde på kundesiden.
     *  Sikkerhed: databasefunktion d3_brukeraktivitet (security definer) læser aktivitetsloggen,
     *  som overlever nulstilling og gemmes 3 måneder. Kun leif.ibsen@gmail.com. Kun antal. */
    async hentBrukeraktivitet(epost, dager = 30) {
      let r;
      try { r = await rpc("d3_brukeraktivitet", { p_epost:epost, p_dager:dager }); }
      catch (e) { throw /ingen tilgang|permission denied/i.test(e.message) ? new DataFeil("Ingen tilgang til brukerstatistikk") : e; }
      return (r || []).map((x) => ({ dato:x.dato, type:x.type, kilde:x.kilde, antall:Number(x.antall) || 0 }));
    },

    /** Logger åbning/eksport i aktivitetsloggen (til statistikken). Fejl ignoreres – må aldrig
     *  forstyrre brugeren. Typer: dashboard_aapnet, eksport_ferdigmelding, eksport_forsendelser,
     *  eksport_faktura, foelgeseddel. Sikkerhed: databasefunktion d3_logg_aktivitet – kun indloggede,
     *  kun kendte typer, "åbnet" højst én gang pr. dag. Gemmer kun bruger, tid, type, kilde. */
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
