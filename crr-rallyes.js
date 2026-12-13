// ─── CHRONO RALLYE RACE — DONNÉES DES RALLYES ──────────────────────────────────
// Un objet par rallye. Benjamin met à jour ce fichier chaque week-end :
//   1) avant le rallye  : engagés, classes, coûts, spéciales + horaires de départ
//   2) pendant le rallye : "resultats" au fur et à mesure des spéciales
// Résultat d'un équipage sur une spéciale = son CLASSEMENT DANS SA CLASSE (nombre),
// ou un statut : "Ab" (abandon) | "Tf" (temps forfaitaire) | "Fo" (forfait avant départ).
// statut : 'a_venir' (coquille, non jouable) -> 'ouvert' (entry list saisie) -> 'termine'.
// Horaires : heure française (offset +02:00 en été).
'use strict';

// Calendrier vide (remis à zéro en déc. 2026) : les rallyes se créent
// désormais depuis la page admin.
const RALLYES = [];

module.exports = { RALLYES };
