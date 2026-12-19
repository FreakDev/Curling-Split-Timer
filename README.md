# Curling Split Timer (CST)

Web app légère (100 % navigateur, sans backend) pour mesurer en temps réel le temps de trajet (*split time*) d'une pierre de curling entre la **back line** et la **hog line**, depuis une caméra fixe posée sur le côté de la glace après la hog line.

## Utilisation

1. Ouvrez l'application (en HTTPS sur mobile) et cliquez sur **Caméra** (ou **Vidéo** pour tester avec un enregistrement).
2. Cliquez sur **Auto-calibrer**, puis ajustez au doigt (avec loupe intégrée) les 4 repères si besoin : `Back`, `Hog`, `Maison G` et `Maison D`.
3. Cliquez sur **Glace vide** lorsque la piste est dégagée.
4. Lancez : le chronomètre démarre au passage de la back line, s'arrête au passage de la hog line et se réarme tout seul pour le lancer suivant.

## Développement

```bash
npm install
npm test
npm run dev
npm run build
```
