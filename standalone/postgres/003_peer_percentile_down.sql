-- Owner 승인 후에만 실행. 비교 동의·연령대·변경 제한 이력이 모두 삭제되며
-- 재활성화 시 재동의가 필요하다. 먼저 비교 요청을 중단한 뒤 실행한다.
begin;
drop function public.check_peer(text,text,jsonb);
drop view check_private.peer_scores;
drop trigger peer_epoch_changed on check_private.owners;
drop function check_private.clear_peer_preference();
drop table check_private.peer_preferences;
commit;
