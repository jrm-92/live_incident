# Relais PRIM pour « Rames en direct »

Ce petit programme tourne gratuitement chez Cloudflare. Il garde la clé PRIM secrète.
Il interroge l'API « Prochains passages – requête ligne » et renvoie à Live Incident les prochains passages de chaque station.

## Installation (une seule fois, environ 10 minutes)

1. Créer un compte gratuit sur https://dash.cloudflare.com/sign-up.
2. Dans le menu de gauche, ouvrir **Compute (Workers)** puis **Workers & Pages**, et cliquer sur **Create**.
3. Choisir **Start with Hello World!**, nommer le Worker `relais-prim`, puis cliquer sur **Deploy**.
4. Cliquer sur **Edit code**. Effacer tout le code affiché et coller **tout** le contenu du fichier `worker.js` de ce dossier, puis cliquer sur **Deploy**.
5. Revenir sur la page du Worker, onglet **Settings**, rubrique **Variables and Secrets**, puis cliquer sur **Add** :
   - Type : **Secret**
   - Variable name : `PRIM_KEY`
   - Value : votre jeton PRIM (rubrique « Mes Clés d'API » sur PRIM)
   - Cliquer sur **Deploy**.
6. Noter l'adresse du Worker, de la forme `https://relais-prim.VOTRE-NOM.workers.dev`.
7. Tester : ouvrir `https://relais-prim.VOTRE-NOM.workers.dev/?ligne=9` dans le navigateur. Une liste de stations avec des nombres doit s'afficher.

Ensuite, donner cette adresse à Claude. Il la renseigne dans `index.html` (constante `RELAIS_PRIM`).

## Bon à savoir

- Le relais n'accepte que les appels venant de `https://live-incident.github.io` (et de l'ancienne adresse `https://jrm-92.github.io`) : liste `ORIGINES` dans `worker.js`.
- Les réponses sont gardées en mémoire 20 secondes, pour limiter le nombre d'appels à PRIM.
- Les positions affichées sont **estimées** à partir des temps d'attente annoncés en station. Ce ne sont pas des positions GPS.

## Diffusion en direct (lien de consultation)

Le relais mémorise les visuels diffusés dans un stockage Cloudflare **KV** (gratuit).

1. Menu de gauche : **Storage & databases** puis **Workers KV**. Cliquer sur **Create** (ou « Create instance ») et nommer l'espace `diffusions`.
2. Retourner sur le Worker `relais-prim`, onglet **Bindings**, puis **Add binding** :
   - Type : **KV namespace**
   - Variable name : `DIFFUSIONS` (en majuscules)
   - KV namespace : `diffusions`
   - Cliquer sur **Add binding** (ou Deploy).
3. **Edit code** : recoller la dernière version de `worker.js`, puis **Deploy**.

Lien général (toutes les lignes) : `https://live-incident.github.io/?direct` ; direct d'une ligne : `?direct=9`. Une ligne peut avoir plusieurs incidents diffusés en même temps : le direct de la ligne les affiche à tour de rôle (15 s chacun, « Incident 1 / 2 » en haut) ; arrêter l'un ne fait pas disparaître les autres.

Le lien de consultation d'une diffusion précise a la forme `https://live-incident.github.io/?voir=XXXXXXXXXX`. Une diffusion sans mise à jour pendant 30 jours est effacée automatiquement.
Chaque écran ouvert interroge le relais toutes les 30 secondes. L'offre gratuite de Cloudflare suffit pour plusieurs dizaines d'écrans.

## Code équipe (plusieurs personnes sur une même diffusion)

Avec un code équipe, toute personne qui l'a saisi une fois sur son appareil peut **modifier ou arrêter n'importe quelle diffusion** :
elle ouvre « Consulter en direct », choisit la ligne, puis touche **✏ Modifier** en bas de l'écran. Plus besoin de s'envoyer un lien de gestion.

1. Worker `relais-prim` → **Edit code** : recoller la dernière version de `worker.js`, puis **Deploy**.
2. Onglet **Settings** → **Variables and Secrets** → **Add** :
   - Type : **Secret**
   - Variable name : `EQUIPE_CODE`
   - Value : un code long et difficile à deviner (par exemple 3 ou 4 mots : `quai-orage-violet-27`)
   - **Deploy**.
3. Dans Live Incident, **page d'accueil** → carte **Connexion équipe** → **Se connecter** (une fois par appareil).

Pour changer de code (départ d'une personne, code diffusé par erreur) : modifier le secret `EQUIPE_CODE`. Les anciens codes ne marchent plus.
Le code n'est jamais mis dans la page : il reste seulement sur les appareils où il a été saisi.
