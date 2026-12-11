# AppForge Studio Android

Application Android emballant AppForge Studio **15.8.8** dans Capacitor. Le générateur de cahier des charges est livré dans `PromptiPro.html`, application HTML autonome distincte. L'application reste offline-first.

## Licence et Cloud V3

Le Worker central est `https://appforge-license-api.lalainaadclick.workers.dev`, son code source est dans `cloud/license-worker/`.

- Les nouveaux essais gratuits sont de **168 heures (7 jours)**. Les enregistrements d'essai déjà créés conservent leur date d'expiration initiale.
- Après activation, le Worker vérifie la licence et l'appareil, puis délivre un jeton Cloud signé de courte durée (jusqu'à six heures). Aucun compte e-mail/mot de passe client n'est requis.
- D1 stocke les licences, les droits Cloud, les instantanés et les révisions. Les écritures de snapshots utilisent `expectedRevision` et renvoient HTTP 409 en cas de conflit.
- R2 est réservé aux pièces jointes/fichiers binaires. Les quotas et limites sont configurés dans `wrangler.toml`; le Worker vérifie les droits avant chaque accès.
- Le client chiffre les instantanés avant leur transfert; le Worker ne fournit pas à lui seul un chiffrement de bout en bout.
- Les migrations SQL sont versionnées dans `cloud/license-worker/migrations/`. Ne pas modifier la base de production manuellement : utiliser le workflow de migration/déploiement prévu et vérifier le résultat.

Le déploiement Worker/D1/R2 est distinct de la compilation Android. La présence du code source ne constitue pas une preuve de déploiement ni un test de restauration. Les tests automatiques disponibles sont `npm run test:cloud` et `npm run test:ultimate`; les tests de bout en bout R2 doivent être réalisés avec une licence de test dédiée.

## Verrouillage et sauvegardes

Le verrouillage général par PIN/biométrie est facultatif et désactivé par défaut. Le coffre utilise AES-GCM/PBKDF2 et Android Keystore. Le partage/restauration passe par les activités Android natives et fonctionne avec Google Drive via le sélecteur système, sans OAuth intégré. La version HTML standalone ne dispose pas du Keystore Android.

## Ouvrir dans Android Studio

1. Installer Node.js 22, JDK 21 et Android SDK 35.
2. Exécuter `npm ci` dans le dossier du projet.
3. Exécuter `npm run sync`.
4. Ouvrir le dossier `android/` dans Android Studio.

## Construire

`npm run sync` prépare les ressources web puis les synchronise dans Android. Les variantes API 23 Debug et API 29 Release sont construites par GitHub Actions. La Release API29 est signée uniquement avec les secrets GitHub de l'organisation.

## Signature

La clé de publication est fournie uniquement par les secrets GitHub `KEYSTORE_BASE64`, `KEY_ALIAS`, `KEYSTORE_PASSWORD` et `KEY_PASSWORD`. Aucun fichier de clé, mot de passe ou jeton ne doit être ajouté au dépôt.
