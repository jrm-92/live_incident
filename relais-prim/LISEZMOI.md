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

- Le relais n'accepte que les appels venant de `https://jrm-92.github.io` (liste `ORIGINES` dans `worker.js`).
- Les réponses sont gardées en mémoire 20 secondes, pour limiter le nombre d'appels à PRIM.
- Les positions affichées sont **estimées** à partir des temps d'attente annoncés en station. Ce ne sont pas des positions GPS.
