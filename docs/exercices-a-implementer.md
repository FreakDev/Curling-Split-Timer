# Exercices à implémenter dans CST

Deux modes d'exercice à ajouter à l'application, tirés de la fiche « Exercices de chronométrage » (sources : Curling Québec, manuel d'exercices, drills 22 et 30). Les termes de curling restent en anglais.

Contexte : le split mesuré par CST est le temps entre la **back line** et la **hog line** proche. Plus le split est court, plus la pierre va loin (environ 0,1 s = 6 pieds / 1,8 m). Ces chiffres dépendent de la glace, des pierres et du lanceur : tout temps de référence doit être recalibrable.

## Exercice 1 : « L'heure de la glisse » (lancer à temps cible)

**Objectif** : reproduire un split demandé (régularité du weight).

**Déroulé**
1. L'appli annonce un split cible avant chaque paire de lancers : 3,50 s (lancers 1-2), 3,70 s (3-4), 3,90 s (5-6), 4,10 s (7-8). Valeurs de la source, à décaler selon la glace du jour.
2. Le lanceur tente de reproduire ce split.
3. CST mesure le split réel et calcule l'écart avec la cible.

**Score par lancer** (barème de la source)
- écart ≤ 0,05 s : 3 points
- écart ≤ 0,10 s : 2 points
- écart ≤ 0,15 s : 1 point
- au-delà : 0 point

Maximum : 24 points sur 8 lancers. Objectif débutant : 8 points au début, puis 12.

**Idées d'implémentation**
- Écran « cible » : afficher le split à reproduire en grand, puis le résultat, l'écart signé (trop rapide / trop lent) et les points.
- Cibles réglables (liste de 8 valeurs par défaut) et décalage global pour la glace du jour.
- Variante : cibles dans le désordre (3,90 puis 3,50 puis 4,10…).
- Cumul des points sur la série, historique des séries.

## Exercice 2 : « Quelle vitesse ? » (estimer avant de voir le chrono)

**Objectif** : relier la sensation du lancer au split réel (auto-évaluation du weight).

**Déroulé**
1. Le lanceur prépare 8 placements (draws ou guards).
2. Après chaque lancer, **avant** d'afficher le chrono, il saisit son split estimé.
3. CST révèle le split mesuré et calcule l'écart entre estimation et réalité.

**Score par lancer**
- écart ≤ 0,10 s : 3 points
- écart ≤ 0,15 s : 2 points
- écart ≤ 0,20 s : 1 point
- au-delà : 0 point

Maximum : 24 points sur 8 lancers.

**Idées d'implémentation**
- Masquer le split mesuré jusqu'à la saisie de l'estimation (pavé numérique ou curseur en centièmes).
- Verrouiller l'estimation une fois validée, pour éviter de la corriger après avoir vu le chrono.
- Variante : annoncer aussi la zone d'arrêt (0 à 5, voir Curling Canada, semaine 8).
- Affichage du biais moyen (le lanceur surestime-t-il ou sous-estime-t-il ?) sur la série.

## Points communs
- Précision d'un chrono manuel : ±0,05 s par clic ; avec la caméra, vérifier l'incertitude réelle de CST avant de fixer les seuils de points.
- Exercices à alterner avec des séances sans chronomètre pour ne pas dépendre de l'outil.
- Fiche complète d'origine : `curling-exercices-chrono.md` (exercices 2 et 3, avec les 6 autres exercices et le tableau de suivi).
