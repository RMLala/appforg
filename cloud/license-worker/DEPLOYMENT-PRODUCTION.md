# Déploiement de production — AppForge License Worker

## Objectif

Le workflow `.github/workflows/deploy-license-worker.yml` est manuel. Il doit être lancé uniquement après validation de la fenêtre de maintenance et des secrets Cloudflare.

Avant toute migration distante, le workflow :
1. vérifie le compte Cloudflare attendu et les secrets du Worker ;
2. vérifie la clé de chiffrement de sauvegarde ;
3. liste les migrations D1 distantes ;
4. exporte la base D1 complète ;
5. chiffre l'export avec AES-256-GCM ;
6. publie l'archive chiffrée comme artefact GitHub Actions (rétention 30 jours) ;
7. seulement ensuite applique les migrations et déploie le Worker ;
8. vérifie les routes publiques et l'état des migrations.

Le fichier SQL en clair est supprimé du runner après chiffrement. La sauvegarde publiée est chiffrée ; elle n'est pas une sauvegarde restaurable sans la clé secrète.

## Secret requis à configurer une seule fois

Dans GitHub : `RMLala/appforg → Settings → Secrets and variables → Actions → New repository secret`.

Nom exact : `D1_BACKUP_ENCRYPTION_KEY`

Générer localement une clé aléatoire de 32 octets :

```bash
openssl rand -hex 32
```

Copier la sortie (64 caractères hexadécimaux) directement dans la valeur du secret. Ne jamais la placer dans le dépôt, un ticket, un artefact, un message ou le code source. Conserver une copie sûre de cette clé dans un gestionnaire de secrets hors GitHub : sans elle, les sauvegardes chiffrées ne pourront pas être déchiffrées.

Le workflow échoue avant toute migration si ce secret est absent ou mal formé.

## Accéder à une sauvegarde

Dans GitHub : `Actions → Deploy AppForge license and cloud Worker → exécution concernée → Artifacts`.

Télécharger l'artefact `appforge-d1-predeploy-backup-<run_id>`. Il contient :
- `appforge-d1-predeploy.sql.enc` : export chiffré ;
- `appforge-d1-predeploy-metadata.json` : format, base, commit, date, taille et empreinte SHA-256.

Le format binaire est : signature `AFD1BKP1` (8 octets), IV aléatoire (12 octets), tag GCM (16 octets), puis texte chiffré. Chiffrement : AES-256-GCM.

## Restauration — procédure prudente

Ne pas restaurer automatiquement sur la base de production. Avant toute restauration :
1. télécharger l'artefact et vérifier l'empreinte SHA-256 indiquée dans le JSON ;
2. déchiffrer hors du runner avec la clé conservée séparément ;
3. restaurer d'abord dans une base D1 de récupération distincte ;
4. vérifier tables, migrations, volumes et cohérence fonctionnelle ;
5. établir un plan de bascule explicite avant toute intervention sur la base de production.

Une restauration directe peut écraser ou désynchroniser des données récentes. Elle nécessite une décision et une sauvegarde distinctes.

## Limites et contrôles restant nécessaires

- L'artefact GitHub est conservé 30 jours ; exporter également les sauvegardes nécessaires vers un stockage privé durable selon la politique d'exploitation.
- La clé de chiffrement n'est pas récupérable depuis GitHub Actions.
- Le workflow ne prouve pas à lui seul le bon fonctionnement métier du Worker : il ne remplace pas les tests d'activation, d'essai de 168 heures, de renouvellement, de révocation, de Cloud Sync ni les tests multi-appareils.
- La collaboration Workspace reste désactivée par défaut par Product ID. N'activer une politique qu'après intégration client et recette réelle sur deux appareils.
- Ne jamais inclure de dump D1 en clair dans un dépôt public ou un artefact accessible sans chiffrement.
