# Entretien 3.0

Application web (PWA) de suivi des tâches d'entretien. Tout reste sur le téléphone (IndexedDB) ; aucune inscription.

## Mettre à jour le site

Remplace les fichiers de ton dépôt par ceux de ce dossier (garde la même adresse). Supprime l'ancien `icon.svg` à la racine : l'icône est maintenant dans `icons/`.

Les données existantes sont reprises telles quelles (même base `EntretienDB`, même format d'export). Les anciennes sauvegardes JSON s'importent toujours.

À chaque nouvelle mise en ligne, change le numéro de version au même endroit dans :
- `sw.js` : `const VERSION = "3.0.0";`
- `index.html` : `core.js?v=3.0.0` et `app.js?v=3.0.0`

Sinon les téléphones gardent l'ancienne version en cache.

## Fichiers

| Fichier | Rôle |
|---|---|
| `index.html` | Interface et styles |
| `app.js` | Fonctionnement de l'app |
| `core.js` | Calcul des échéances et base de données (partagé avec le service worker) |
| `sw.js` | Hors ligne, notifications, rappels en arrière-plan |
| `manifest.json`, `icons/` | Installation sur l'écran d'accueil |
| `fonts/` | Police Barlow (licence libre OFL) |
| `serveur-rappels/` | Serveur de rappels gratuit, facultatif (voir son LISEZMOI) |

## Rappels

| | Sans serveur | Avec le serveur de rappels |
|---|---|---|
| Android (Chrome, app installée) | Rappel quotidien possible ; c'est Chrome qui décide du moment, selon l'usage de l'app | Rappel chaque jour à l'heure choisie |
| iPhone (iOS 16.4+, app sur l'écran d'accueil) | Pastille sur l'icône quand l'app s'ouvre ; aucun rappel app fermée | Rappel chaque jour à l'heure choisie |
| Ordinateur | Pastille et rappels si le navigateur est ouvert | Rappel chaque jour à l'heure choisie |

## Raccourcis clavier (ordinateur)

- `n` : nouvelle tâche
- `/` : rechercher
