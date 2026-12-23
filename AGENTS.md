# AGENTS.md — Règles et guide du projet AppForge Studio

Ce fichier mémorise les préférences du propriétaire du projet et le fonctionnement technique du dépôt afin que chaque future conversation démarre dans les meilleures conditions.

## 1. Préférences et accompagnement

- **Langue** : toujours répondre en **français**.
- **Niveau d'explication** : explications simples, claires et pédagogiques (le propriétaire est débutant).
- **Guidage étape par étape** : à chaque action à faire sur GitHub ou ailleurs, préciser exactement :
  - quel bouton cliquer,
  - quoi vérifier,
  - ce qui va se passer ensuite.

## 2. Sécurité GitHub

- **Ne jamais pousser directement sur `main`.**
- Toujours créer une **nouvelle branche**, faire les modifications dessus, pousser cette branche, puis ouvrir une **Pull Request (PR)** pour que le propriétaire puisse vérifier et valider avant la fusion.

## 3. Secrets et sécurité

- **Ne jamais écrire** de mots de passe, clés API, jetons (`ADMIN_API_TOKEN`, `CODE_HASH_PEPPER`, `LICENSE_SIGNING_PRIVATE_JWK`), fichiers de signature (`.jks`, `.keystore`, `keystore.properties`) ou fichiers `.env` dans le code ou dans Git.
- Les secrets de signature Android et de déploiement restent **uniquement dans les secrets GitHub Actions** (`KEYSTORE_BASE64`, `KEY_ALIAS`, `KEYSTORE_PASSWORD`, `KEY_PASSWORD`, etc.).
- Les secrets du Worker Cloudflare sont gérés via **Wrangler secrets** (`wrangler secret put`) ou les secrets GitHub Actions dédiés.

## 4. À propos du projet

**AppForge Studio** gère :
1. **Le Worker Cloudflare de licences et de synchronisation Cloud** (`cloud/license-worker/`) :
   - API centrale : `https://appforge-license-api.lalainaadclick.workers.dev`
   - Base de données **D1** (`appforge-licenses`) : licences, droits Cloud, quotas, essais gratuits (168h / 7 jours), instantanés versionnés (`expectedRevision`, erreur HTTP 409 en cas de conflit) et migrations SQL versionnées dans `cloud/license-worker/migrations/`.
   - Stockage **R2** : fichiers binaires / pièces jointes avec vérification des droits et des quotas avant chaque accès.
   - **Modes de licence** (`licenses.license_mode`) :
     - `individual` : licence commerciale individuelle (par défaut).
     - `collaborative` : licence organisationnelle avec espace partagé (Workspace) et rôles `Owner` / `Editor` / `Viewer` (nécessite une politique produit autorisant Cloud + collaboration + Workspace).
     - `owner_master` : licence interne d'administration à vie rattachée à `BM_OWNER_PRODUCT_ID`, sans date d'expiration, pour administrer l'ensemble des produits via Business Manager.
   - Formules commerciales indépendantes du mode : `monthly`, `annual`, `lifetime`.
   - Aucun compte e-mail/mot de passe requis pour l'activation client de base : le Worker vérifie la licence + l'appareil puis délivre un jeton Cloud signé de courte durée (jusqu'à 6 heures).
   - **Important** : ne jamais modifier la base de production manuellement ; utiliser uniquement les workflows GitHub Actions / migrations versionnées après sauvegarde.
2. **L'application Android (Capacitor)** :
   - Emballage d'AppForge Studio dans `android/`.
   - Compilation et signature automatisées via `.github/workflows/android.yml` (API 23 Debug et API 29 Release).
   - Version HTML autonome distincte : `PromptiPro.html`.

## 5. Vérifications obligatoires après chaque modification

Après chaque modification du code :
1. **Compiler et synchroniser** (si le code web ou Android est touché) :
   ```bash
   npm run build
   npm run sync
   ```
   *(Attention : `npm run sync` met à jour `android/app/src/main/assets/public/index.html`, à inclure uniquement si la modification concerne le bundle web/Android.)*
2. **Lancer les tests automatisés** :
   ```bash
   npm run test:worker        # Tests du Worker Cloudflare (licences, quotas, R2, Workspace)
   npm run test:cloud         # Tests du SDK client Cloud et du bundle Android
   npm run test:ultimate      # Tests d'intégration Ultimate Business
   npm run test:collaboration # Tests UI collaboration + Worker
   ```
3. **Expliquer au propriétaire** comment voir et tester le résultat (aperçu web, diff de la Pull Request ou artefact / exécution GitHub Actions).

## 6. Environnement automatique

- Le fichier `.agents/environment.json` installe automatiquement les dépendances Node.js (`npm ci --no-audit --no-fund`) au démarrage de chaque nouvelle conversation.
- Prérequis : Node.js 22 (déjà installé), JDK 21 (pour Android).
