/**
 * pages/delais.js — Analyse des delais
 */
(function() {
  'use strict';

  var C = ANEF.constants;
  var U = ANEF.utils;
  var D = ANEF.data;
  var M = ANEF.math;
  var CH = ANEF.charts;
  var F = ANEF.filters;

  var state = {
    summaries: [],
    snapshots: [],
    grouped: null,
    filters: {}
  };

  document.addEventListener('DOMContentLoaded', async function() {
    CH.registerDarkTheme();
    var loading = document.getElementById('loading');
    var main = document.getElementById('main-content');

    try {
      var snapshots = await D.loadData();
      if (!snapshots.length) {
        loading.innerHTML = '<div class="error-msg"><p>' + ANEF.t('delais.no_data_available') + '</p></div>';
        return;
      }

      state.snapshots = snapshots;
      state.grouped = D.groupByDossier(snapshots);
      state.summaries = D.computeDossierSummaries(state.grouped);
      state.filters = F.readFiltersFromURL();

      loading.style.display = 'none';
      main.style.display = 'block';

      var prefectures = D.getUniquePrefectures(state.summaries);
      initFilters(prefectures);
      initEstimator(prefectures);
      initCohortes(prefectures);
      renderAll();
      // Isolé comme la prévision : une erreur dans cette section ne doit pas
      // emporter l'estimateur et les tableaux, qui sont le cœur de la page.
      try { renderCohortes(); } catch (e) { console.warn('[Délais] cohortes indisponibles:', e); }

      // Lazy-render bar chart when details is opened
      var details = document.getElementById('barchart-details');
      if (details) {
        details.addEventListener('toggle', function() {
          if (details.open) renderAll();
        });
      }

    } catch (error) {
      loading.innerHTML = '<div class="error-msg"><p>' + ANEF.t('common.error') + ' : ' + U.escapeHtml(error.message) + '</p></div>';
    }
  });

  function initFilters(prefectures) {
    // Statuts présents dans les dossiers en cours (page délais exclut les dossiers terminés)
    var availableStatuses = {};
    for (var si = 0; si < state.summaries.length; si++) {
      if (state.summaries[si].isFinished) continue;
      var st = (state.summaries[si].statut || '').toLowerCase();
      if (st) availableStatuses[st] = true;
    }
    var availableList = Object.keys(availableStatuses);

    F.createPrefectureMultiSelect('filter-prefecture-container', prefectures, state.filters.prefecture, function(v) {
      state.filters.prefecture = v; syncAndRender();
    });
    F.createStatusFilter('filter-status-container', state.filters.statut, function(v) {
      state.filters.statut = v; syncAndRender();
    }, { filterStatuses: availableList });
    F.createOutcomeFilter('filter-outcome-container', state.filters.outcome, function(v) {
      state.filters.outcome = v; syncAndRender();
    });
  }

  function syncAndRender() {
    F.writeFiltersToURL(state.filters);
    renderAll();
  }

  // Signature des filtres → cache des dérivés. Le toggle "détails" rappelle
  // renderAll sans changer les filtres : on réutilise alors filtered/grouped.
  function filterSig() {
    var f = state.filters;
    var p = f.prefecture;
    // Inclut TOUS les champs lus par applyFilters (statut/step/prefecture/outcome/
    // complement/search), même ceux sans UI sur cette page : sig complète par contrat.
    return [f.statut || '', f.step || '', f.outcome || '', f.complement || '',
            f.search || '', (Array.isArray(p) ? p.slice().sort().join(',') : (p || ''))
           ].join('||');
  }

  function getFiltered() {
    var sig = filterSig();
    if (state._sig !== sig) {
      // Exclude finished dossiers (step ≥ 11 or negative outcome) from all stats —
      // they skew averages toward longer durations.
      state._filtered = D.applyFilters(state.summaries, state.filters)
        .filter(function(s) { return !s.isFinished; });
      var hashes = state._filtered.map(function(s) { return s.fullHash; });
      state._filteredGrouped = getFilteredGrouped(hashes);
      // Snapshots BRUTS pour computeDurationByStatus (cf. note dans data.js).
      state._filteredSnapshots = D.getSnapshotsForHashes(state.snapshots, hashes);
      state._sig = sig;
    }
    return state._filtered;
  }

  function getFilteredGrouped(filteredHashes) {
    var set = {};
    for (var i = 0; i < filteredHashes.length; i++) set[filteredHashes[i]] = true;
    var out = new Map();
    state.grouped.forEach(function(snaps, hash) {
      if (set[hash]) out.set(hash, snaps);
    });
    return out;
  }

  function renderAll() {
    var filtered = getFiltered();
    var filteredGrouped = state._filteredGrouped;

    var countEl = document.getElementById('filter-count');
    if (filtered.length === 0) {
      countEl.textContent = ANEF.t('delais.no_match');
    } else {
      countEl.textContent = ANEF.tn('delais.dossiers_ongoing', filtered.length);
    }

    // Chart: cumulative time since deposit (first arrival at each step).
    var durations = D.computeDurationByStatus(state._filteredSnapshots)
      .filter(function(d) { return d.etape >= 2 && d.count >= 3; });

    // Table: time SPENT at each step (observed transitions only)
    var waitTimes = D.computeStepWaitTimes(filteredGrouped)
      .filter(function(d) { return d.etape >= 2 && d.count >= 3; });

    renderDurationBarChart(durations);
    renderPercentileTable(waitTimes);
  }

  // ─── Estimator ───────────────────────────────────────────

  var estimatorStatut = 'verification_formelle_a_traiter';
  var estimatorPrefecture = '';

  function initEstimator(prefectures) {
    ANEF.ui.createStatusSelect('estimator-status-container', {
      includeAll: false,
      defaultValue: 'verification_formelle_a_traiter',
      placeholder: ANEF.t('delais.search_status'),
      onChange: function(statusCode) {
        estimatorStatut = statusCode;
        updateEstimator();
      }
    });

    F.createSearchablePrefectureDropdown('estimator-prefecture-container', prefectures, '', function(v) {
      estimatorPrefecture = v;
      updateEstimator();
    }, { allLabel: ANEF.t('delais.all_prefectures') });

    updateEstimator();
  }

  function updateEstimator() {
    var statut = estimatorStatut;
    var pref = estimatorPrefecture || null;
    // Isolé : une erreur de prévision ne doit pas casser les 3 cartes d'estimation.
    try { renderPrevision(statut, pref); } catch (e) { console.warn('[Délais] prévision indisponible:', e); }
    var currentInfo = C.STATUTS[statut];
    var currentRang = currentInfo ? currentInfo.rang : 0;

    // Collect all snapshots, optionally filtered by prefecture
    var snaps = state.snapshots;
    if (pref) {
      var prefHashes = {};
      for (var p = 0; p < state.summaries.length; p++) {
        if (state.summaries[p].prefecture === pref) prefHashes[state.summaries[p].fullHash] = true;
      }
      snaps = snaps.filter(function(s) { return prefHashes[s.public_id || s.dossier_hash]; });
    }

    // Group days since deposit by rang
    var byRang = {};
    for (var i = 0; i < snaps.length; i++) {
      var sn = snaps[i];
      if (!sn.date_depot || !sn.date_statut || !sn.etape) continue;
      var d = U.daysDiff(sn.date_depot, sn.date_statut);
      if (d === null) continue;
      var snStatut = sn.statut ? sn.statut.toLowerCase() : '';
      var snInfo = snStatut ? C.STATUTS[snStatut] : null;
      var snRang = snInfo ? snInfo.rang : (sn.etape * 100);
      if (!byRang[snRang]) byRang[snRang] = [];
      byRang[snRang].push(d);
    }

    var currentDays = byRang[currentRang] || [];

    // Collect all target days from rangs beyond current
    var targetDays = [];
    var rangs = Object.keys(byRang).map(Number).sort(function(a, b) { return a - b; });
    for (var e = 0; e < rangs.length; e++) {
      if (rangs[e] > currentRang) {
        targetDays = targetDays.concat(byRang[rangs[e]]);
      }
    }

    var confEl = document.getElementById('est-confidence');

    if (!currentDays.length || !targetDays.length) {
      U.setText('est-p25', '\u2014');
      U.setText('est-p50', '\u2014');
      U.setText('est-p75', '\u2014');
      confEl.innerHTML = '<span class="confidence-dot confidence-low"></span> ' + ANEF.t('delais.not_enough_data');
      return;
    }

    // Conditional remaining time estimation:
    // For each target dossier, compute excess over current median.
    // Keep only positive diffs (dossiers that took longer than your current median).
    // This avoids selection bias where fast-completing dossiers skew the estimate to 0.
    var medianCurrent = M.percentile(currentDays, 50);
    var remainingDays = [];
    for (var t = 0; t < targetDays.length; t++) {
      var diff = targetDays[t] - medianCurrent;
      if (diff > 0) remainingDays.push(diff);
    }

    // Fallback: if too few positive diffs, use all diffs clamped to 0
    if (remainingDays.length < 3) {
      remainingDays = [];
      for (var t2 = 0; t2 < targetDays.length; t2++) {
        remainingDays.push(Math.max(0, targetDays[t2] - medianCurrent));
      }
    }

    if (!remainingDays.length) {
      U.setText('est-p25', '\u2014');
      U.setText('est-p50', '\u2014');
      U.setText('est-p75', '\u2014');
      confEl.innerHTML = '<span class="confidence-dot confidence-low"></span> ' + ANEF.t('delais.not_enough_data');
      return;
    }

    var remainP25 = Math.round(M.percentile(remainingDays, 25));
    var remainP50 = Math.round(M.percentile(remainingDays, 50));
    var remainP75 = Math.round(M.percentile(remainingDays, 75));

    U.setText('est-p25', U.formatDuration(remainP25));
    U.setText('est-p50', U.formatDuration(remainP50));
    U.setText('est-p75', U.formatDuration(remainP75));

    var totalSample = currentDays.length + targetDays.length;
    var confidence = totalSample >= 15 ? 'high' : totalSample >= 6 ? 'medium' : 'low';
    var cls = confidence === 'high' ? 'confidence-high' : confidence === 'medium' ? 'confidence-medium' : 'confidence-low';
    var label = confidence === 'high' ? ANEF.t('delais.confidence_high')
              : confidence === 'medium' ? ANEF.t('delais.confidence_medium')
              : ANEF.t('delais.confidence_low');
    confEl.innerHTML = '<span class="confidence-dot ' + cls + '"></span> ' + label +
      ' \u2014 ' + ANEF.t('delais.confidence_basis', {
        current: ANEF.tn('delais.dossiers_at_status', currentDays.length),
        target: ANEF.tn('delais.dossiers_more_advanced', targetDays.length)
      });
  }

  // ─── Prévision (Vague 2) : branches probables + chaîne décomposée ───
  // CAA et CAE restent DISTINCTS (statut brut) — cohérent avec le reste du site.
  function _prevGrouped(pref) {
    if (!pref) return state.grouped;
    var fg = new Map();
    state.grouped.forEach(function(snaps, h) {
      for (var x = 0; x < snaps.length; x++) {
        if (snaps[x].prefecture === pref) { fg.set(h, snaps); break; }
      }
    });
    return fg;
  }

  function renderPrevision(statut, pref) {
    var el = document.getElementById('est-breakdown');
    if (!el) return;
    var code = (statut || '').toLowerCase();
    var info = C.STATUTS[code];
    var rang = info ? info.rang : 0;

    if (rang >= 1101) { el.innerHTML = '<p class="prev-note">' + ANEF.t('delais.prev_at_decret') + '</p>'; return; }

    var grp = _prevGrouped(pref);
    var branches, waitTimes;
    if (!pref) {
      if (!state._branchesAll) state._branchesAll = M.computeBranchesByStatus(grp);
      if (!state._waitAll) state._waitAll = D.computeStepWaitTimes(grp);
      branches = state._branchesAll; waitTimes = state._waitAll;
    } else {
      branches = M.computeBranchesByStatus(grp);
      waitTimes = D.computeStepWaitTimes(grp);
    }
    var est = M.estimateToDecret(statut, waitTimes);
    var br = branches[code];

    // Branches sortantes : avancée (to_rang > courant) avec assez d'échantillon (≥3).
    var fwd = br ? br.branches.filter(function(b) { return b.to_rang > rang && b.sample >= 3; }) : [];
    var totalFwd = 0; fwd.forEach(function(b) { totalFwd += b.count; });
    fwd = fwd.slice(0, 5);

    if (!fwd.length && !est.chain.length) {
      el.innerHTML = '<p class="prev-note">' + ANEF.t('delais.prev_empty') + '</p>';
      return;
    }

    var html = '';
    if (fwd.length) {
      html += '<div class="prev-block"><div class="prev-head">' + U.escapeHtml(ANEF.t('delais.prev_branches_title')) +
        ' <span class="prev-basis">· ' + ANEF.tn('delais.prev_branches_basis', totalFwd) + '</span></div><ul class="prev-branches">';
      for (var i = 0; i < fwd.length; i++) {
        var b = fwd[i];
        var pct = totalFwd ? Math.round(b.count / totalFwd * 100) : b.pct;
        var bInfo = C.STATUTS[b.to];
        var label = (bInfo && (bInfo.explication || bInfo.phase)) || b.to_phase || b.to;
        html += '<li class="prev-branch">' +
          '<span class="pb-label" title="' + U.escapeHtml(label) + '">' + U.escapeHtml(label) + '</span>' +
          '<span class="pb-bar"><span class="pb-fill" style="width:' + pct + '%"></span></span>' +
          '<span class="pb-pct">' + pct + '%</span>' +
          '<span class="pb-med">~' + U.escapeHtml(U.formatDuration(b.median_days)) + '</span></li>';
      }
      html += '</ul></div>';
    }

    if (est.chain.length) {
      html += '<div class="prev-block"><div class="prev-head">' + U.escapeHtml(ANEF.t('delais.prev_chain_title')) +
        ' <span class="prev-basis">· ' + U.escapeHtml(ANEF.t('delais.prev_chain_total')) + ' ≈ ' + U.escapeHtml(U.formatDuration(est.p50)) + '</span></div>' +
        '<div class="prev-chain">';
      for (var j = 0; j < est.chain.length; j++) {
        var c = est.chain[j];
        // Préfixe le n° de sous-étape (9.1/9.2/…) pour distinguer p.ex. les 2 sous-états SDANF.
        var sub = (c.rang % 100 !== 0) ? (C.formatSubStep(c.rang) + ' ') : '';
        html += (j > 0 ? '<span class="chain-arrow">→</span>' : '') +
          '<span class="chain-node"><span class="cn-phase">' + U.escapeHtml(sub + c.phase) + '</span>' +
          '<span class="cn-days">' + U.escapeHtml(U.formatDuration(c.p50)) + '</span></span>';
      }
      html += '</div></div>';
    }

    el.innerHTML = html;
  }

  // Short names for step 9 sub-statuts (acronyms SDANF/SCEC kept, descriptor i18n)
  var STEP9_SHORT = {
    'controle_sdanf': 'SDANF ' + ANEF.t('delais.step9_control'),
    'controle_a_affecter': 'SDANF ' + ANEF.t('delais.step9_affect'),
    'controle_a_effectuer': 'SDANF ' + ANEF.t('delais.step9_control'),
    'controle_en_attente_pec': 'SCEC ' + ANEF.t('delais.step9_transmit'),
    'controle_pec_a_faire': 'SCEC ' + ANEF.t('delais.step9_verify')
  };

  /** Build label — for step 9 sub-statuts show detailed name */
  function labelWithStatus(d) {
    if (d.statut && STEP9_SHORT[d.statut]) {
      var sub = C.formatSubStep(d.rang);
      return sub + '. ' + d.phase + ' (' + STEP9_SHORT[d.statut] + ')';
    }
    return d.etape + '. ' + d.phase;
  }

  /** Short label for chart axes */
  function shortLabel(d) {
    if (d.statut && STEP9_SHORT[d.statut]) {
      return C.formatSubStep(d.rang) + '. ' + STEP9_SHORT[d.statut];
    }
    return d.etape + '. ' + d.phase;
  }

  /** Ultra-short label for cramped mobile viewports — uses PHASE_SHORT */
  function compactLabel(d) {
    if (d.statut && STEP9_SHORT[d.statut]) {
      return C.formatSubStep(d.rang) + ' ' + STEP9_SHORT[d.statut];
    }
    return d.etape + '. ' + (C.PHASE_SHORT[d.etape] || d.phase);
  }

  // ─── Cohortes : d'une étape de base à une étape cible ────
  //
  // Section volontairement INDÉPENDANTE des filtres du haut de page : ceux-ci
  // écartent les dossiers terminés, alors qu'ici les dossiers déjà naturalisés
  // sont la seule source d'historique complet. Elle a donc son propre
  // sélecteur de préfecture.

  var cohorteBase = 'entretien';
  var cohorteCible = 901;
  var cohortePrefecture = '';
  var _moisFmt = null;

  function cssVarLocal(nom) {
    return getComputedStyle(document.documentElement).getPropertyValue(nom).trim();
  }

  /** Un pourcentage à une décimale, dans la langue courante : « 0,2 % » en
   *  français, « 0.2% » en anglais. Sans cela le séparateur décimal restait
   *  anglais partout. */
  function nombre(v) {
    var n = Number(v);
    if (isNaN(n)) return '—';
    return n.toLocaleString(ANEF.i18n.locale(), { maximumFractionDigits: 1 });
  }
  function pourcent(v) { return nombre(v) + ' %'; }

  /** '2026-04' → 'avr. 2026', dans la langue courante. */
  function moisLisible(mois) {
    if (!mois) return '';
    if (!_moisFmt) _moisFmt = new Intl.DateTimeFormat(ANEF.i18n.locale(), { month: 'short', year: 'numeric' });
    var d = new Date(mois + '-01T00:00:00');
    return isNaN(d) ? mois : _moisFmt.format(d);
  }

  /** Étapes cibles proposées : celles réellement présentes dans les données,
   *  POSTÉRIEURES à l'étape de base, et hors issues terminales — rien ne suit
   *  un décret publié ou un refus, la notion de « sortie » n'y a pas de sens.
   *  Sans le plancher, choisir « entretien → étape 4 » renverrait une section
   *  vide : l'entretien est l'étape 7, aucun dossier n'a l'un avant l'autre. */
  function ciblesPossibles(base) {
    var plancher = base === 'depot' ? 0 : 700;
    var compte = {};
    state.grouped.forEach(function(snaps) {
      for (var i = 0; i < snaps.length; i++) {
        var info = C.STATUTS[String(snaps[i].statut || '').toLowerCase()];
        var rang = info ? info.rang : (Number(snaps[i].etape) || 0) * 100;
        if (rang <= plancher || rang >= 1200) continue;
        compte[rang] = (compte[rang] || 0) + 1;
      }
    });
    var rangs = Object.keys(compte).map(Number)
      .filter(function(r) { return compte[r] >= 40; })
      .sort(function(a, b) { return a - b; });
    return rangs.map(function(r) {
      var code = null;
      for (var k in C.STATUTS) { if (C.STATUTS[k].rang === r) { code = k; break; } }
      var info = code ? C.STATUTS[code] : null;
      var nom = info ? info.explication : (C.PHASE_NAMES[C.rangToStep(r)] || '');
      return { rang: r, label: C.formatSubStep(r) + ' — ' + nom };
    });
  }

  function initCohortes(prefectures) {
    var selBase = document.getElementById('cohorte-base');
    var selCible = document.getElementById('cohorte-cible');
    var selPref = document.getElementById('cohorte-prefecture');
    if (!selBase || !selCible || !selPref) return;

    var toutes = document.createElement('option');
    toutes.value = '';
    toutes.textContent = ANEF.t('delais.all_prefectures');
    selPref.appendChild(toutes);
    prefectures.forEach(function(p) {
      var o = document.createElement('option');
      o.value = p;
      o.textContent = p;
      selPref.appendChild(o);
    });

    function remplirCibles() {
      var cibles = ciblesPossibles(cohorteBase);
      var dispo = cibles.map(function(c) { return c.rang; });
      selCible.innerHTML = '';
      cibles.forEach(function(c) {
        var o = document.createElement('option');
        o.value = String(c.rang);
        o.textContent = c.label;
        selCible.appendChild(o);
      });
      // Garder le choix de l'utilisateur s'il reste proposé ; sinon 9.1, le cas
      // qui motivait la demande ; sinon la première cible disponible.
      if (dispo.indexOf(cohorteCible) === -1) {
        cohorteCible = dispo.indexOf(901) !== -1 ? 901 : (dispo[0] || 0);
      }
      selCible.value = String(cohorteCible);
    }

    remplirCibles();
    selBase.addEventListener('change', function() {
      cohorteBase = selBase.value;
      remplirCibles();   // le plancher des cibles dépend de l'étape de base
      renderCohortes();
    });
    selCible.addEventListener('change', function() {
      cohorteCible = Number(selCible.value);
      renderCohortes();
    });
    selPref.addEventListener('change', function() {
      cohortePrefecture = selPref.value;
      renderCohortes();
    });
  }

  function renderCohortes() {
    if (!state.grouped) return;
    var res = D.computeCohortes(state.grouped, state.summaries, {
      base: cohorteBase,
      cibleRang: cohorteCible,
      prefecture: cohortePrefecture || null
    });
    renderCohortePhrase(res);
    renderCohorteChart(res);
    renderSurvieStats(res);
    renderSurvieChart(res);
    renderCohorteTable(res);
  }

  function renderCohortePhrase(res) {
    var el = document.getElementById('cohorte-phrase');
    if (!el) return;
    if (!res.suffisantEnCours) { el.innerHTML = ''; return; }
    var intervalle = (res.moisBas === res.moisHaut)
      ? moisLisible(res.moisBas)
      : ANEF.t('cohortes.range', { from: moisLisible(res.moisBas), to: moisLisible(res.moisHaut) });
    // Deux tournures distinctes plutôt qu'un sujet interchangeable : « toutes
    // préfectures confondues traite » ne s'accorde dans aucune des langues.
    var cle = 'cohortes.phrase_' + (res.base === 'depot' ? 'depot' : 'entretien')
            + (res.prefecture ? '' : '_all');
    el.innerHTML = ANEF.t(cle, {
      lieu: U.escapeHtml(res.prefecture || ''),
      intervalle: U.escapeHtml(intervalle),
      n: res.totalEnCours
    });
  }

  function renderCohorteChart(res) {
    var canvas = document.getElementById('cohorte-chart');
    var noData = document.getElementById('cohorte-no-data');
    if (!canvas) return;
    if (!res.suffisantEnCours) {
      // `destroy()` AVANT le masquage : Chart.js restaure les styles d'origine
      // du canvas en se détruisant, et remettait donc `display` à sa valeur
      // initiale — le graphique vide restait affiché sous le message.
      CH.destroy('cohorte');
      canvas.style.display = 'none';
      noData.style.display = 'block';
      return;
    }
    canvas.style.display = 'block';
    noData.style.display = 'none';

    var couleur = cssVarLocal('--primary') || '#3b82f6';
    var config = CH.barConfig(
      res.enCours.map(function(c) { return moisLisible(c.mois); }),
      [{
        label: ANEF.t('cohortes.chart_dossiers'),
        data: res.enCours.map(function(c) { return c.n; }),
        backgroundColor: couleur + '99',
        borderColor: couleur,
        borderWidth: 1,
        borderRadius: 4
      }],
      { datalabels: false }
    );
    // Série unique : une légende ne ferait que répéter le titre.
    config.options.plugins.legend = { display: false };
    // Les cohortes anciennes sont rares mais réelles (un dossier resté bloqué
    // depuis 2023 mérite d'apparaître) : on garde toutes les barres et on
    // n'allège que les étiquettes, sinon l'axe devient illisible.
    config.options.scales = config.options.scales || {};
    config.options.scales.x = config.options.scales.x || {};
    config.options.scales.x.ticks = Object.assign({}, config.options.scales.x.ticks, {
      autoSkip: true,
      maxTicksLimit: canvas.parentElement.getBoundingClientRect().width < 500 ? 6 : 14,
      maxRotation: 45
    });
    config.options.plugins.tooltip = config.options.plugins.tooltip || {};
    config.options.plugins.tooltip.callbacks = {
      label: function(item) { return ANEF.tn('cohortes.n_dossiers', item.raw); }
    };
    CH.create('cohorte', 'cohorte-chart', config);
  }

  function renderSurvieStats(res) {
    function fmt(j) {
      if (!res.suffisantCourbe) return '—';
      if (j === null) return ANEF.t('cohortes.not_reached');
      return U.formatDuration(j);
    }
    U.setText('cohorte-q25', fmt(res.q25));
    U.setText('cohorte-median', fmt(res.mediane));
    U.setText('cohorte-q75', fmt(res.q75));
    var note = document.getElementById('cohorte-censure');
    if (note) {
      note.textContent = res.total
        ? ANEF.t('cohortes.censored_note', { total: res.total, sortis: res.nEvenements, attente: res.nCensures })
        : '';
    }
  }

  function renderSurvieChart(res) {
    var canvas = document.getElementById('survie-chart');
    var noData = document.getElementById('survie-no-data');
    if (!canvas) return;
    if (!res.suffisantCourbe) {
      CH.destroy('survie');   // cf. renderCohorteChart : destroy avant masquage
      canvas.style.display = 'none';
      noData.style.display = 'block';
      return;
    }
    canvas.style.display = 'block';
    noData.style.display = 'none';

    // L'unité suit le pas choisi par le calcul : semaines pour les étapes
    // rapides, mois sinon. Sans cela, une étape franchie en un mois n'avait
    // qu'un ou deux points sur l'axe.
    var cleDuree = res.pasJours === 7 ? 'cohortes.after_weeks' : 'cohortes.after_months';
    var cleAxe = res.pasJours === 7 ? 'cohortes.axis_weeks' : 'cohortes.axis_months';

    // Axe des abscisses LINÉAIRE, pas catégoriel : le dernier point tombe sur
    // la fin réelle de la zone fiable, qui n'est pas un multiple du pas. Sur un
    // axe catégoriel il aurait été espacé comme les autres, déformant l'échelle
    // de temps juste là où la courbe devient intéressante.
    var couleur = cssVarLocal('--primary-light') || '#60a5fa';
    var config = CH.lineConfig(
      [],
      [{
        label: ANEF.t('cohortes.chart_passed'),
        data: res.courbe.map(function(p) { return { x: p.jours, y: p.passes }; }),
        borderColor: couleur,
        backgroundColor: couleur + '22',
        borderWidth: 2,
        pointRadius: 0,
        pointHitRadius: 14,
        fill: true,
        tension: 0
      }],
      { ySuffix: ' %' }
    );
    config.options.plugins.legend = { display: false };
    config.options.plugins.tooltip = config.options.plugins.tooltip || {};
    config.options.plugins.tooltip.callbacks = {
      title: function(items) {
        var p = res.courbe[items[0].dataIndex] || {};
        return ANEF.tn(cleDuree, Math.round(p.jours / res.pasJours));
      },
      label: function(item) {
        return ANEF.t('cohortes.tooltip_passed', {
          pct: nombre(item.raw.y),   // le « % » est déjà dans la traduction
          n: (res.courbe[item.dataIndex] || {}).aRisque
        });
      }
    };
    config.options.scales.y.max = 100;
    // Graduations sur des multiples entiers de l'unité, sinon l'axe affiche
    // « 3,4 mois » entre deux points.
    var dernier = res.courbe[res.courbe.length - 1].jours || res.pasJours;
    var cran = res.pasJours * Math.max(1, Math.ceil(dernier / res.pasJours / 10));
    config.options.scales.x = Object.assign({}, config.options.scales.x, {
      type: 'linear',
      min: 0,
      max: dernier,
      title: { display: true, text: ANEF.t(cleAxe) },
      ticks: Object.assign({}, config.options.scales.x.ticks, {
        stepSize: cran,
        callback: function(v) { return Math.round(v / res.pasJours); }
      })
    });
    CH.create('survie', 'survie-chart', config);
  }

  function renderCohorteTable(res) {
    var tbody = document.getElementById('cohorte-tbody');
    if (!tbody) return;
    if (!res.suffisantCourbe) {
      tbody.innerHTML = '<tr><td colspan="3" class="no-data">' + ANEF.t('delais.no_data') + '</td></tr>';
      return;
    }
    var cleDuree = res.pasJours === 7 ? 'cohortes.after_weeks' : 'cohortes.after_months';
    // `num` aligne à droite et met les chiffres en chasse fixe : c'est la
    // convention du tableau de percentiles juste au-dessus, et sans elle les
    // valeurs se calaient à gauche sous des en-têtes alignés à droite.
    tbody.innerHTML = res.courbe.map(function(p) {
      return '<tr><td>' + U.escapeHtml(ANEF.tn(cleDuree, p.pas)) + '</td>'
           + '<td class="num">' + pourcent(p.passes) + '</td>'
           + '<td class="num">' + p.aRisque + '</td></tr>';
    }).join('');
  }

  // ─── Duration Bar Chart ──────────────────────────────────

  function renderDurationBarChart(durations) {
    var canvas = document.getElementById('duration-bar-chart');
    var noData = document.getElementById('duration-bar-no-data');

    if (!durations.length) {
      canvas.style.display = 'none';
      noData.style.display = 'block';
      CH.destroy('durationBar');
      return;
    }

    canvas.style.display = 'block';
    noData.style.display = 'none';

    // Use container width (not viewport) — more reliable when chart is inside a narrow card
    var containerW = canvas.parentElement.getBoundingClientRect().width;
    var isMobile = containerW < 500;
    var chartLabels = durations.map(isMobile ? compactLabel : shortLabel);
    var fullLabels = durations.map(labelWithStatus);
    var step9Colors = { 'controle_sdanf': '#f59e0b', 'controle_a_affecter': '#f59e0b', 'controle_a_effectuer': '#d97706', 'controle_en_attente_pec': '#b45309', 'controle_pec_a_faire': '#92400e' };
    var colors = durations.map(function(d) {
      if (d.statut && step9Colors[d.statut]) return step9Colors[d.statut];
      return C.STEP_COLORS[d.etape] || C.STEP_COLORS[0];
    });

    var avgValues = durations.map(function(d) { return d.avg_days; });
    var medValues = durations.map(function(d) { return d.median_days; });

    var datasets = [
      {
        label: ANEF.t('delais.legend_average'),
        data: avgValues,
        backgroundColor: colors.map(function(c) { return c + '99'; }),
        borderColor: colors,
        borderWidth: 1,
        borderRadius: 4
      },
      {
        label: ANEF.t('delais.legend_median'),
        data: medValues,
        backgroundColor: '#f59e0b55',
        borderColor: '#f59e0b',
        borderWidth: 1,
        borderRadius: 4
      }
    ];

    var daySuffix = ANEF.t('dur.day_short');
    var config = CH.barConfig(chartLabels, datasets, { suffix: daySuffix, ySuffix: daySuffix, datalabels: false });

    // Horizontal layout: step labels on Y-axis (readable, no rotation),
    // days on X-axis. One row per step — scales nicely for 12+ bars.
    config.options.indexAxis = 'y';
    config.options.scales = {
      x: {
        ticks: { color: '#94a3b8', callback: function(v) { return v + ' ' + daySuffix; } },
        grid: { color: '#1e293b' },
        beginAtZero: true
      },
      y: {
        ticks: { color: '#e2e8f0', font: { size: isMobile ? 10 : 12 }, autoSkip: false },
        grid: { display: false }
      }
    };
    config.options.plugins.legend = { position: 'top', labels: { color: '#e2e8f0', usePointStyle: true, boxWidth: 12 } };
    config.options.plugins.tooltip = config.options.plugins.tooltip || {};
    config.options.plugins.tooltip.callbacks = config.options.plugins.tooltip.callbacks || {};
    config.options.plugins.tooltip.callbacks.title = function(items) {
      return fullLabels[items[0].dataIndex] || items[0].label;
    };
    config.options.plugins.tooltip.callbacks.label = function(item) {
      return item.dataset.label + ' : ' + U.formatDuration(Math.round(item.raw));
    };
    CH.create('durationBar', 'duration-bar-chart', config);
  }

  // ─── Percentile Table ────────────────────────────────────

  function renderPercentileTable(durations) {
    var tbody = document.getElementById('percentile-tbody');
    if (!durations.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="no-data">' + ANEF.t('delais.no_data') + '</td></tr>';
      return;
    }

    var html = '';
    for (var i = 0; i < durations.length; i++) {
      var d = durations[i];
      var days = d.days || [];
      html += '<tr>' +
        '<td>' + U.escapeHtml(labelWithStatus(d)) + '</td>' +
        '<td class="num">' + (days.length ? U.formatDuration(Math.round(M.percentile(days, 25))) : '\u2014') + '</td>' +
        '<td class="num">' + (days.length ? U.formatDuration(Math.round(M.percentile(days, 50))) : '\u2014') + '</td>' +
        '<td class="num">' + (days.length ? U.formatDuration(Math.round(M.percentile(days, 75))) : '\u2014') + '</td>' +
        '<td class="num">' + d.count + '</td>' +
      '</tr>';
    }
    tbody.innerHTML = html;
  }


})();
