import type {DatabaseClient} from '../db/pool.js';

// Caller holds the identity mapping lock and verified that user_id is still null.
export async function createMappedWallet(client:DatabaseClient,issuer:string,subject:string){
  const user=await client.query("insert into users (status) values ('active')");
  if(!user.insertId)throw new Error('Missing user ID');
  const wallet=await client.query("insert into credit_accounts (user_id, account_scope) values ($1, 'personal')",[user.insertId]);
  if(!wallet.insertId)throw new Error('Missing account ID');
  const updated=await client.query('update customer_external_identities set user_id=$1, account_id=$2 where issuer=$3 and subject=$4 and user_id is null',
    [user.insertId,wallet.insertId,issuer,subject]);
  if(updated.affectedRows!==1)throw new Error('Customer identity changed');
  return {user_id:user.insertId,account_id:wallet.insertId};
}
