/**
 * Chi puo' leggere un file del deposito: chi l'ha caricato e, se e' una foto o
 * una registrazione consegnata, i docenti del corso a cui e' stata consegnata.
 * Senza corso la legge solo chi l'ha caricata.
 */
export const CAN_READ_UPLOAD_SQL = `
  CREATE OR REPLACE FUNCTION sillabo_private.can_read_upload(object_name text, object_owner text, uid text)
  RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
    SELECT object_name LIKE 'uploads/' || uid || '/%'
      OR object_owner = uid
      OR EXISTS (
        SELECT 1
        FROM (
          SELECT p.class_id FROM public.photo_corrections p
          WHERE p.image_object_path = '/objects/' || object_name
          UNION ALL
          SELECT w.class_id FROM public.written_exam_submissions w
          WHERE w.audio_object_path = '/objects/' || object_name
        ) work
        JOIN public.class_teachers ct ON ct.class_id = work.class_id
        JOIN public.teachers t ON t.id = ct.teacher_id
        WHERE t.auth_user_id = uid
      )
  $fn$`;
