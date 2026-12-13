# Activer la collaboration V3 par produit

Le mode multi-utilisateur est **optionnel et piloté par produit**. La valeur par défaut pour tout nouveau produit est :
- Cloud activé par défaut uniquement si l'offre le prévoit ;
- espace partagé désactivé ;
- collaboration désactivée ;
- un utilisateur maximal.

## Depuis AppForge Studio V15

1. Ouvrir **Licences & déblocages**.
2. Se connecter au Worker avec le jeton administrateur (conservé uniquement en mémoire de l'onglet).
3. Dans **Politique Cloud & utilisateurs par application**, choisir le Product ID.
4. Pour un produit collaboratif, activer :
   - Cloud autorisé ;
   - Espace de travail partagé ;
   - Mode collaboratif.
5. Définir le nombre maximal d'utilisateurs (2 à 100) et le plafond d'appareils (1 à 10).
6. Enregistrer puis relire la politique pour confirmer les valeurs retournées par le Worker.

Le Worker refuse une configuration collaborative si le Cloud ou le workspace est désactivé, ou si maxUsers est inférieur à 2.

## Depuis Business Ultimate

Dans la gestion des applications, utiliser **Paramètres Cloud & utilisateurs**. Les champs enregistrés sont les mêmes et sont transmis à l'API d'administration du Worker.

## API d'administration (usage serveur uniquement)

Lecture :
```http
GET /admin/apps/{PRODUCT_ID}/features
Authorization: Bearer $ADMIN_API_TOKEN
```

Activation :
```http
PUT /admin/apps/{PRODUCT_ID}/features
Authorization: Bearer $ADMIN_API_TOKEN
Content-Type: application/json

{
  "cloudEnabled": true,
  "workspaceEnabled": true,
  "collaborationEnabled": true,
  "maxUsers": 10,
  "maxDevices": 3
}
```

Désactivation :
```json
{
  "cloudEnabled": true,
  "workspaceEnabled": false,
  "collaborationEnabled": false,
  "maxUsers": 1,
  "maxDevices": 3
}
```

**Sécurité :** ne jamais appeler ces routes directement depuis une application cliente, un HTML public ou un APK. Le jeton administrateur est un secret serveur et ne doit jamais être intégré au frontend.

## Limite fonctionnelle

Activer la politique D1 n'implémente pas à lui seul les comptes et la synchronisation dans le client. Chaque application doit intégrer les routes Workspace V3 et ses écrans correspondants, puis être testée avec deux appareils. Une application qui ne possède pas ce client collaboratif reste mono-utilisateur, même si son produit est techniquement configurable.

## CPV

CPV Management Pro est le premier client qui utilise :
- une licence commerciale pour l'organisation ;
- un compte Owner ;
- des invitations code/QR ;
- des comptes Editor et Viewer ;
- un workspace commun.

Ne pas activer la collaboration sur d'autres Product IDs avant intégration et validation de leur client.
