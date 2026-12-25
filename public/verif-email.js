// Rappel « vérifie ton adresse e-mail », le même dans les trois jeux.
// Règle : tout le monde peut jouer et enregistrer ses résultats ; il faut une adresse vérifiée pour
// apparaître dans les classements. En attendant, le joueur est seul à s'y voir.
(function () {
  var aFaire = false;
  function jeton() { try { return localStorage.getItem('azr_token') || ''; } catch (e) { return ''; } }
  var st = document.createElement('style');
  st.textContent = '.verif-mail{margin:14px 0;padding:13px 16px;border:1px solid #f97316;border-radius:12px;background:rgba(14,16,19,.92);color:#d5d9de;font-size:14px;line-height:1.5;text-align:left;text-transform:none;letter-spacing:0}'
    + '.verif-mail b{display:block;color:#fff}'
    + '.verif-mail button{margin-top:10px;border:0;border-radius:8px;padding:10px 16px;background:#f97316;color:#141414;font-family:var(--font-titre);font-weight:600;font-size:13px;cursor:pointer}'
    + '.verif-mail button:disabled{opacity:.6;cursor:default}'
    + '.verif-mail span{margin-left:10px;font-size:13px}';
  document.head.appendChild(st);
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.verif-mail button');
    if (!b) return;
    var m = b.nextElementSibling; b.disabled = true; m.textContent = 'Envoi…';
    fetch('/api/verify/resend', { method: 'POST', headers: { Authorization: 'Bearer ' + jeton() } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        m.textContent = d.ok ? 'Lien envoyé. Regarde aussi tes spams.' : (d.error || 'Réessaie plus tard.');
        if (!d.ok) b.disabled = false;
      })
      .catch(function () { m.textContent = 'Serveur injoignable.'; b.disabled = false; });
  });
  window.VerifEmail = {
    // Demande au serveur si l'adresse reste à vérifier, puis appelle suite() si c'est le cas
    charger: function (suite) {
      if (!jeton()) return;
      fetch('/api/me', { headers: { Authorization: 'Bearer ' + jeton() }, cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (d) { aFaire = !!(d && d.ok && d.aEmail && !d.email_verifie); if (aFaire && suite) suite(); })
        .catch(function () {});
    },
    html: function () {
      return aFaire ? '<div class="verif-mail"><b>Vérifie ton adresse e-mail pour apparaître dans les classements</b>'
        + 'Tes résultats sont bien enregistrés, mais les autres joueurs ne t\'y voient pas encore. Un lien t\'a été envoyé par mail.<br>'
        + '<button type="button">Renvoyer le lien</button><span role="status"></span></div>' : '';
    }
  };
})();
