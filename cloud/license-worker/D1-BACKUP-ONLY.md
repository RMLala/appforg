# Sauvegarde D1 AppForge — mode isolé sans déploiement

Workflow : `.github/workflows/backup-license-d1.yml`

## Objet

Créer une sauvegarde chiffrée de la base distante `appforge-licenses`, vérifier son déchiffrement et sa restauration dans une base D1 locale éphémère, puis publier uniquement l'archive chiffrée.

## Déclenchement

- Automatique : tous les jours à 02:15 UTC (05:15 à Madagascar).
- Manuel : GitHub → Actions → **AppForge D1 — encrypted backup only** → Run workflow → branche `main`.

## Garanties de périmètre

Le workflow :
- valide les identifiants Cloudflare et le format de la clé de chiffrement ;
- exporte la base distante avec `wrangler d1 export --remote` ;
- chiffre l'export avec AES-256-GCM ;
- vérifie l'authenticité GCM et déchiffre une copie temporaire ;
- restaure le SQL dans une base D1 locale éphémère avec `wrangler d1 execute --local` ;
- supprime les fichiers SQL en clair du runner, même en cas d'échec de l'étape de vérification ;
- publie uniquement le fichier chiffré et ses métadonnées SHA-256 ;
- conserve l'artefact GitHub pendant 90 jours.

Aucune migration, aucun déploiement Worker, aucune modification de secret et aucune écriture métier sur D1 distante ne sont effectués. La restauration de contrôle est strictement locale et éphémère.

## Artefact produit

Nom : `appforge-d1-backup-<run_id>`

Contenu :
- `appforge-d1-backup.sql.enc` : sauvegarde AES-256-GCM ;
- `appforge-d1-backup-metadata.json` : base, commit, date, taille et empreinte SHA-256.

Format binaire : signature `AFD1BKP1` (8 octets), IV (12 octets), tag GCM (16 octets), puis texte chiffré.

## Archivage Dropbox

L'artefact GitHub doit être copié dans :
`/APPFORGE STUDIO/AppForge Infrastructure/D1 — Database & migrations/`

À ce stade, l'archivage Dropbox est une opération distincte : le workflow GitHub ne dispose pas d'un accès Dropbox configuré. Ne jamais déposer le SQL en clair ni la clé de chiffrement dans Dropbox.

La conservation GitHub de 90 jours est un tampon, pas un substitut à l'archivage durable. La sauvegarde doit être copiée vers Dropbox après chaque exécution planifiée tant que l'intégration sécurisée Dropbox n'est pas mise en place.

## Restauration réelle

Le contrôle local vérifie que le fichier peut être authentifié, déchiffré et exécuté dans une base locale. Il ne remplace pas encore un exercice de restauration sur une base D1 distante de récupération distincte.

Ne jamais restaurer directement sur la base de production sans décision explicite. Une restauration distante de test nécessite une base D1 dédiée, distincte de `appforge-licenses`.
