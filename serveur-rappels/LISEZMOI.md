# Serveur de rappels (gratuit, Cloudflare)

Ce petit serveur envoie chaque jour, aux heures choisies dans l'app, un signal à ton téléphone quand une tâche est due. Le téléphone affiche alors la liste à jour, même si l'app est fermée. C'est la seule façon d'avoir des rappels fiables sur **iPhone**, et c'est plus fiable que le rappel sans serveur sur Android.

Coût : 0 $ (plan gratuit de Cloudflare Workers, pas de carte de crédit). Durée : environ 10 minutes, une seule fois.

Le serveur ne garde que l'adresse d'abonnement du téléphone, son fuseau horaire, l'heure du rappel et la prochaine date d'échéance. Aucun nom de tâche n'y est envoyé.

## 1. Créer le Worker

1. Crée un compte gratuit sur dash.cloudflare.com.
2. Va dans **Workers & Pages** puis **Create application**.
3. Choisis **Start with Hello World!**, nomme-le par exemple `entretien-rappels`, puis **Deploy**.
4. Ouvre le Worker, choisis **Edit Code**, efface tout le contenu et colle celui de `worker.js` (ce dossier).
5. Clique sur **Deploy**.

## 2. Ajouter le stockage (KV)

1. Va dans **Workers KV** (menu Stockage) puis **Create instance**, nomme-le `rappels`.
2. Retourne dans le Worker, onglet **Bindings**, puis **Add binding** > **KV namespace**.
3. **Variable name** : `RAPPELS` (en majuscules, exactement). Choisis l'espace `rappels`, puis **Add binding**.

## 3. Ajouter le déclencheur horaire

1. Dans le Worker : **Settings** > **Triggers** > **Cron Triggers** > ajouter.
2. Expression : `0 * * * *` (toutes les heures, à l'heure pile).

Le serveur vérifie chaque heure ; il envoie un rappel à chaque heure choisie dans l'app (une ou deux par jour), seulement s'il reste une tâche à faire.

## 4. (Facultatif) Ton courriel de contact

Dans **Settings** > **Variables and Secrets**, ajoute `CONTACT` = `mailto:ton@courriel.com`. Les services de notification (Apple, Google) l'utilisent seulement pour joindre l'expéditeur en cas de problème.

## 5. Vérifier

Ouvre l'adresse du Worker dans un navigateur (par exemple `https://entretien-rappels.ton-nom.workers.dev`). Tu dois voir :

```
{"ok":true,"service":"Entretien : serveur de rappels"}
```

Si tu vois « Liaison KV RAPPELS manquante », refais l'étape 2.

## 6. Connecter l'app

1. **iPhone** : l'app doit être installée (Safari > Partager > Sur l'écran d'accueil) et ouverte depuis l'icône. iOS 16.4 ou plus récent.
   **Android** : installe l'app depuis Chrome (menu > Installer l'application).
2. Dans l'app : **Réglages** > **Serveur de rappels**, colle l'adresse du Worker, puis **Connecter** et accepte les notifications.
3. Touche **Tester** : une notification doit arriver en quelques secondes.

Chaque téléphone de la maison peut se connecter au même serveur.

## Bon à savoir

- Le rappel revient chaque jour tant qu'une tâche est en retard. Il s'arrête dès qu'elle est marquée comme faite ou reportée (l'app met le serveur à jour toute seule).
- Si tu changes l'heure du rappel dans l'app, le serveur est mis à jour automatiquement.
- Limites du plan gratuit : 100 000 requêtes par jour et 1 000 écritures KV par jour. Une famille en utilise quelques dizaines.
- L'adresse du Worker n'est pas secrète au sens fort : quelqu'un qui la connaît pourrait s'y abonner, mais ne pourrait rien lire ni t'envoyer de message. Ne la publie simplement pas.
