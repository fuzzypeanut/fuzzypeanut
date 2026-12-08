use super::*;
use axum::extract::Path as RoutePath;

#[derive(Deserialize, PartialEq, Default)]
#[serde(rename_all = "kebab-case")]
enum View {
    Recent,
    #[default]
    Personal,
    Shared,
    Starred,
    #[serde(skip)]
    Accessible,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
enum Sort {
    #[default]
    Modified,
    Name,
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Listing {
    view: View,
    sort: Sort,
    search: String,
    after: Option<Uuid>,
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: Uuid,
    title: String,
    revision: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    role: String,
    starred: bool,
    preview: Option<String>,
}

pub(super) async fn listing(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    query: Result<Query<Listing>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let Query(query) = query.map_err(|_| INVALID)?;
    let mut items = list(&app,&who,query,26).await?;
    let next = (items.len() > 25).then(|| items[24].id);
    items.truncate(25);
    Ok(Json(json!({"items":items,"nextCursor":next})))
}

pub(super) async fn office_listing(app: &App, who: &Claims, search: &str, after: Option<Uuid>, count: i64)
    -> Result<Vec<fp_office_provider::Resource>, Fault>
{
    Ok(list(app,who,Listing{view:View::Accessible,sort:Sort::Modified,search:search.into(),after},count).await?
        .into_iter().map(|entry| fp_office_provider::Resource {
            id:entry.id,title:entry.title,updated_at:entry.updated_at,role:entry.role,
        }).collect())
}

async fn list(app: &App, who: &Claims, query: Listing, count: i64) -> Result<Vec<Entry>,Fault> {
    let search = query.search.trim();
    let preview = query.view != View::Accessible;
    if (preview && search.len() > 256) || search.chars().any(char::is_control) {
        return Err(INVALID);
    }
    let matching = match query.view {
        View::Personal => "d.actor = $2",
        View::Shared => "d.actor <> $2",
        View::Starred => "s.actor IS NOT NULL",
        View::Recent => "d.updated_at >= now() - interval '30 days'",
        View::Accessible => "TRUE",
    };
    let (cursor, order) = match query.sort {
        Sort::Modified => ("(d.updated_at,d.id) < (c.updated_at,c.id)", "d.updated_at DESC,d.id DESC"),
        Sort::Name => ("(lower(d.title),d.id) > (lower(c.title),c.id)", "lower(d.title),d.id"),
    };
    let matched=if query.view == View::Personal { Vec::new() } else {
        let candidates: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT g.group_id FROM document_group_grant g
             JOIN document d ON (d.organization,d.id)=(g.organization,g.document_id)
             WHERE g.organization=$1 AND d.deleted_at IS NULL AND d.actor<>$2 LIMIT 129")
            .bind(&who.organization_id).bind(who.sub).fetch_all(&app.db).await?;
        if candidates.len()>128 { return Err(UNAVAILABLE); }
        groups::authorized_matches(app,who,&candidates).await?.matched_group_ids
    };
    let statement = format!(
        "SELECT d.id,d.title,d.revision,d.updated_at,
                document_role($1,d.id,$2,$5) AS role,s.actor IS NOT NULL AS starred,
                CASE WHEN $7 THEN left(d.content #>> '{{content,0,content,0,text}}',160) END AS preview
         FROM document d
         LEFT JOIN document_star s ON (s.organization,s.document_id,s.actor)=(d.organization,d.id,$2)
         LEFT JOIN document c ON c.organization=$1 AND c.id=$4 AND c.deleted_at IS NULL
            AND document_role($1,c.id,$2,$5) IS NOT NULL
         WHERE d.organization=$1 AND d.deleted_at IS NULL AND document_role($1,d.id,$2,$5) IS NOT NULL
           AND ({matching}) AND ($3='' OR strpos(lower(d.title),lower($3)) > 0)
           AND ($4::uuid IS NULL OR {cursor})
         ORDER BY {order} LIMIT $6"
    );
    Ok(sqlx::query_as(&statement)
        .bind(&who.organization_id).bind(who.sub).bind(search).bind(query.after).bind(&matched).bind(count).bind(preview)
        .fetch_all(&app.db).await?)

}

pub(super) async fn star(
    State(app): State<Arc<App>>, RoutePath(id): RoutePath<Uuid>, method: Method, headers: HeaderMap,
) -> Result<Json<Value>, Fault> {
    let who = actor(&app, &headers).await?;
    let mut tx = app.db.begin().await?;
    let scope = (&who.organization_id, id, who.sub);
    sqlx::query("SELECT id FROM document WHERE organization=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE")
        .bind(scope.0).bind(scope.1).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role=groups::access(&app,&mut tx,&who,id).await?;
    if role.is_none() { return Err(MISSING); }
    let statement = match method {
        Method::PUT => "INSERT INTO document_star (organization,document_id,actor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        Method::DELETE => "DELETE FROM document_star WHERE organization=$1 AND document_id=$2 AND actor=$3",
        _ => return Err(INVALID),
    };
    sqlx::query(statement).bind(scope.0).bind(scope.1).bind(scope.2).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({"starred":method == Method::PUT})))
}
